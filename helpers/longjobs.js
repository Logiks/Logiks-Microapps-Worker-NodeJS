//Long running jobs (eg. loop over 100000 records) that survive restarts, retry on errors and can be monitored.
//
//Why handlers are registered by name: a function cannot be saved to disk. Only {type, params, state} is
//persisted, so after a restart the job is matched back to its handler through its type.
//
//  1. Register at startup (plugin/controller/service):
//
//     LONGJOBS.register("crm.recalculate", async (ctx) => {
//         const ids = await loadIds(ctx.params.filter);
//         await ctx.each(ids, async (id) => { await recalc(id); }, { batchSize: 200 });
//         return { done: true };                    //saved as job.result
//     }, { maxAttempts: 5 });
//
//  2. Start it (returns at once with the job id):
//
//     const job = await LONGJOBS.start("crm.recalculate", { filter: "active" }, { title: "Recalculate" });
//
//  3. Monitor / control:  LONGJOBS.get(id)  LONGJOBS.list({status})  LONGJOBS.cancel(id)  LONGJOBS.retry(id)
//
//Handler context (ctx):
//  ctx.params                 the params given to start()
//  ctx.state                  your own resume data, persisted. Eg. ctx.state.cursor = lastId
//  ctx.each(items, fn, opts)  loop that checkpoints its position, so a restart continues where it stopped
//  ctx.progress(done, total)  manual progress for loops you drive yourself
//  ctx.save()                 force a checkpoint now
//  ctx.log(msg)               kept with the job (last 200 lines)
//  ctx.check()                throws when cancelled or the worker is stopping, call it inside your own loops
//  ctx.signal                 AbortSignal for the same, pass it to fetch/axios
//
//Rules for handlers: they will run again from the checkpoint after a crash, so the work done between
//two checkpoints can repeat. Make per item work idempotent. To fail without retrying, throw an error
//with err.retryable = false.
//
//Storage is one JSON file per job in LONGJOBS_DIR (default <root>/data/longjobs). A job belongs to the
//worker with the same NODE_ID, which is the one that resumes it. Never share a directory between workers
//that have the same NODE_ID.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CONCURRENCY = parseInt(process.env.LONGJOBS_CONCURRENCY || "2", 10);
const CHECKPOINT_MS = 1000;       //min gap between disk writes of progress
const KEEP_FINISHED_DAYS = parseInt(process.env.LONGJOBS_KEEP_DAYS || "7", 10);
const MAX_LOGS = 200;
const MAX_ERROR_SAMPLES = 100;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

const HANDLERS = new Map();      //type -> {fn, opts}
const JOBS = new Map();          //id -> job (in memory copy of the file)
const RUNTIME = new Map();       //id -> {abort, lastSave, timer}
const QUEUE = [];                //ids waiting for a free slot
let RUNNING = 0;
let READY = false;
let STOPPING = false;

//status: queued | running | retrying | completed | failed | cancelled
const ACTIVE = ["queued", "running", "retrying"];

const api = module.exports = {

	initialize: function() {
		api.resume();
	},

	//Call once the handlers are registered, picks up the jobs left over from before the restart
	resume: function() {
		if(READY) return;
		READY = true;

		fs.mkdirSync(dir(), { recursive: true });
		const nodeID = owner();
		const cutoff = Date.now() - KEEP_FINISHED_DAYS * 86400_000;
		let resumed = 0;

		for(const file of fs.readdirSync(dir())) {
			if(!file.endsWith(".json")) continue;
			let job;
			try {
				job = JSON.parse(fs.readFileSync(path.join(dir(), file), "utf8"));
			} catch(e) {
				console.error("LONGJOBS: unreadable job file", file, e.message);
				continue;
			}
			if(job.owner !== nodeID) continue;

			if(!ACTIVE.includes(job.status)) {
				if(job.finishedAt && job.finishedAt < cutoff) fs.rmSync(path.join(dir(), file), { force: true });
				else JOBS.set(job.id, job);
				continue;
			}

			//was running (or waiting) when the worker went down, run again from its checkpoint
			JOBS.set(job.id, job);
			job.status = "queued";
			job.resumed = (job.resumed || 0) + 1;
			addLog(job, `Resumed after restart (#${job.resumed}) from checkpoint`);
			persist(job);
			resumed++;
			enqueue(job.id);
		}

		//a clean stop only needs to flush, a crash is covered by the checkpoints already on disk
		const stop = () => api.shutdown();
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		console.log("\x1b[32m%s\x1b[0m", `LongJobs ready, resumed ${resumed} job(s)`);
	},

	register: function(type, fn, opts = {}) {
		if(typeof fn !== "function") throw new Error("LONGJOBS.register needs a function");
		HANDLERS.set(type, { fn, opts });

		//a handler registered after resume() (late plugin load) may be what a waiting job needs
		if(READY) pump();
	},

	//opts: {title, maxAttempts, key}
	//key makes it idempotent, a second start with the same key while the first is active returns the first
	start: async function(type, params = {}, opts = {}) {
		if(!READY) api.resume();
		if(!HANDLERS.has(type)) throw new Error(`No longjob handler registered for '${type}'`);

		if(opts.key) {
			for(const j of JOBS.values()) {
				if(j.key === opts.key && ACTIVE.includes(j.status)) return view(j);
			}
		}

		const handlerOpts = HANDLERS.get(type).opts;
		const job = {
			id: crypto.randomUUID(),
			type,
			title: opts.title || type,
			key: opts.key || null,
			owner: owner(),
			status: "queued",
			params,
			state: {},
			progress: { done: 0, total: null, percent: null },
			attempts: 0,
			maxAttempts: opts.maxAttempts || handlerOpts.maxAttempts || 3,
			resumed: 0,
			result: null,
			error: null,
			failures: { count: 0, samples: [] },
			logs: [],
			createdAt: Date.now(),
			startedAt: null,
			updatedAt: Date.now(),
			finishedAt: null
		};
		JOBS.set(job.id, job);
		addLog(job, "Queued");
		persist(job);
		enqueue(job.id);
		return view(job);
	},

	get: function(id) {
		const job = JOBS.get(id);
		return job ? view(job, true) : null;
	},

	list: function(filter = {}) {
		return Array.from(JOBS.values())
			.filter(j => (!filter.status || j.status === filter.status) && (!filter.type || j.type === filter.type))
			.sort((a, b) => b.createdAt - a.createdAt)
			.map(j => view(j));
	},

	cancel: function(id) {
		const job = JOBS.get(id);
		if(!job || !ACTIVE.includes(job.status)) return false;

		const rt = RUNTIME.get(id);
		if(rt && job.status === "running") {
			job.cancelRequested = true;       //the handler stops at its next ctx.check()/each() step
			rt.abort.abort();
			addLog(job, "Cancel requested");
			persist(job);
		} else {
			clearTimeout(rt && rt.timer);
			const i = QUEUE.indexOf(id);
			if(i >= 0) QUEUE.splice(i, 1);
			finish(job, "cancelled");
		}
		return true;
	},

	//Run a failed or cancelled job again, it continues from its checkpoint
	retry: function(id) {
		const job = JOBS.get(id);
		if(!job || !["failed", "cancelled"].includes(job.status)) return false;
		job.status = "queued";
		job.attempts = 0;
		job.error = null;
		job.cancelRequested = false;
		job.finishedAt = null;
		addLog(job, "Manual retry");
		persist(job);
		enqueue(id);
		return true;
	},

	//For the health/monitor endpoints
	stats: function() {
		const out = { running: RUNNING, queued: QUEUE.length, byStatus: {} };
		for(const j of JOBS.values()) out.byStatus[j.status] = (out.byStatus[j.status] || 0) + 1;
		return out;
	},

	shutdown: function() {
		if(STOPPING) return;
		STOPPING = true;
		for(const [id, rt] of RUNTIME) {
			clearTimeout(rt.timer);
			rt.abort.abort();             //handlers stop at their next check, the running state stays on disk
			const job = JOBS.get(id);
			if(job) persist(job);
		}
	}
};

// ---------------------------------------------------------------- scheduling

function enqueue(id) {
	if(!QUEUE.includes(id)) QUEUE.push(id);
	pump();
}

function pump() {
	while(!STOPPING && RUNNING < CONCURRENCY) {
		const i = QUEUE.findIndex(id => HANDLERS.has(JOBS.get(id).type));   //skip jobs whose handler is not loaded yet
		if(i < 0) return;
		const id = QUEUE.splice(i, 1)[0];
		RUNNING++;
		execute(JOBS.get(id)).finally(() => { RUNNING--; pump(); });
	}
}

async function execute(job) {
	const { fn } = HANDLERS.get(job.type);
	const abort = new AbortController();
	const rt = { abort, lastSave: 0, timer: null };
	RUNTIME.set(job.id, rt);

	job.status = "running";
	job.attempts++;
	job.startedAt = job.startedAt || Date.now();
	addLog(job, `Attempt ${job.attempts}/${job.maxAttempts} started`);
	persist(job);

	const ctx = makeContext(job, rt);
	try {
		job.result = (await fn(ctx)) ?? null;
		if(job.cancelRequested) return finish(job, "cancelled");
		if(job.progress.total) job.progress = progressOf(job.progress.total, job.progress.total);
		finish(job, "completed");
	} catch(err) {
		if(err && err.code === "LONGJOB_STOP") {
			if(job.cancelRequested) finish(job, "cancelled");
			else {                                 //worker is stopping: leave it running on disk, the next start resumes it
				job.attempts--;
				persist(job);
			}
			return;
		}

		job.error = { message: err && err.message || String(err), stack: err && err.stack, at: Date.now() };
		const retryable = !err || err.retryable !== false;
		if(retryable && job.attempts < job.maxAttempts) {
			const wait = Math.min(BACKOFF_BASE_MS * 2 ** (job.attempts - 1), BACKOFF_MAX_MS);
			job.status = "retrying";
			addLog(job, `Failed: ${job.error.message}. Retry in ${Math.round(wait / 1000)}s`);
			persist(job);
			rt.timer = setTimeout(() => enqueue(job.id), wait);
		} else {
			addLog(job, `Failed: ${job.error.message}`);
			finish(job, "failed");
		}
	} finally {
		if(job.status !== "retrying") RUNTIME.delete(job.id);
	}
}

function finish(job, status) {
	job.status = status;
	job.finishedAt = Date.now();
	if(status === "completed") job.error = null;
	addLog(job, status[0].toUpperCase() + status.slice(1));
	persist(job);
	RUNTIME.delete(job.id);
}

// ---------------------------------------------------------------- handler context

function makeContext(job, rt) {
	const stopError = () => Object.assign(new Error("Job stopped"), { code: "LONGJOB_STOP" });

	const ctx = {
		id: job.id,
		params: job.params,
		state: job.state,
		signal: rt.abort.signal,

		check() {
			if(rt.abort.signal.aborted || STOPPING) throw stopError();
		},

		log(msg) {
			addLog(job, msg);
		},

		progress(done, total) {
			job.progress = progressOf(done, total ?? job.progress.total);
			throttledSave(job, rt);
		},

		save() {
			persist(job);
			rt.lastSave = Date.now();
		},

		//Loop with a checkpoint after every batch. A restart continues at state.each.cursor
		//opts: {batchSize=100, concurrency=1, continueOnError=true}
		async each(items, fn, opts = {}) {
			const batchSize = opts.batchSize || 100;
			const concurrency = Math.max(1, opts.concurrency || 1);
			const continueOnError = opts.continueOnError !== false;
			const mark = job.state.each = job.state.each || { cursor: 0 };

			for(; mark.cursor < items.length; ) {
				const end = Math.min(mark.cursor + batchSize, items.length);
				const batch = [];
				for(let i = mark.cursor; i < end; i++) batch.push(i);

				for(let k = 0; k < batch.length; k += concurrency) {
					ctx.check();
					await Promise.all(batch.slice(k, k + concurrency).map(async i => {
						try {
							await fn(items[i], i);
						} catch(err) {
							if(!continueOnError || (err && err.retryable === false && err.fatal)) throw err;
							job.failures.count++;
							if(job.failures.samples.length < MAX_ERROR_SAMPLES) {
								job.failures.samples.push({ index: i, error: err && err.message || String(err) });
							}
						}
					}));
				}

				mark.cursor = end;
				ctx.progress(end, items.length);
				ctx.save();
			}
		}
	};
	return ctx;
}

// ---------------------------------------------------------------- storage

function dir() {
	return process.env.LONGJOBS_DIR || path.join(LOGIKS_CONFIG.ROOT_PATH, "data", "longjobs");
}

function owner() {
	return process.env.NODE_ID || "default";
}

//write to a temp file then rename, so a crash never leaves a half written job
function persist(job) {
	job.updatedAt = Date.now();
	const file = path.join(dir(), job.id + ".json");
	try {
		fs.writeFileSync(file + ".tmp", JSON.stringify(job));
		fs.renameSync(file + ".tmp", file);
	} catch(e) {
		console.error("LONGJOBS: could not save job", job.id, e.message);
	}
}

function throttledSave(job, rt) {
	if(Date.now() - rt.lastSave < CHECKPOINT_MS) return;
	rt.lastSave = Date.now();
	persist(job);
}

function addLog(job, msg) {
	job.logs.push({ t: Date.now(), msg: String(msg) });
	if(job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
}

function progressOf(done, total) {
	return { done, total: total ?? null, percent: total ? Math.min(100, Math.floor(done * 100 / total)) : null };
}

//summary form hides params/state/logs unless full is asked for
function view(job, full = false) {
	const { params, state, logs, ...summary } = job;
	return full ? { ...summary, params, state, logs } : summary;
}
