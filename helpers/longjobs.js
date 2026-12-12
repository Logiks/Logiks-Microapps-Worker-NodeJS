//Long running jobs (eg. loop over 100000 records) that survive restarts, retry on errors and can be monitored.
//Guide: docs/Readme_longjobs.md
//
//Why handlers are registered by name: a function cannot be saved to disk. Only {type, params, state} is
//persisted, so after a restart the job is matched back to its handler through its type.
//
//  1. Register at startup (plugin/controller/service):
//
//     LONGJOBS.register("crm.recalculate", async (ctx) => {
//         const ids = await loadIds(ctx.params.filter);       //must come out in the same order every time
//         await ctx.each(ids, async (id) => { await recalc(id); }, { batchSize: 200 });
//         return { done: true };                    //saved as job.result
//     }, { maxAttempts: 5, timeoutMs: 3600_000 });
//
//  2. Start it (returns at once with the job):
//
//     const job = await LONGJOBS.start("crm.recalculate", { filter: "active" }, { title: "Recalculate" });
//
//  3. Monitor / control:
//     get(id) list({status,type}) cancel(id) retry(id) pause(id) unpause(id) stats() health() types()
//
//  4. Get told:  LONGJOBS.events.on("failed" | "completed" | "cancelled", (job) => ...)
//
//Options, for register() as the default and for start() per job:
//  maxAttempts  tries before the job fails (3)
//  timeoutMs    one attempt may take at most this long, 0 = no limit (env LONGJOBS_TIMEOUT_MIN)
//  stallMs      an attempt that shows no sign of life (ctx.each step, progress, log, save) for this long fails, 0 = off
//  priority     higher runs first when jobs wait for a free slot (0)
//  remote       register() only. true lets the AppServer start this type through worker.jobs.start
//
//Handler context (ctx):
//  ctx.params                 the params given to start()
//  ctx.state                  your own resume data, persisted. Eg. ctx.state.cursor = lastId
//  ctx.each(items, fn, opts)  loop that checkpoints its position, so a restart continues where it stopped.
//                             opts: batchSize (100), concurrency (1), continueOnError (true),
//                             name ("default", give each loop of a job its own name), onChange ("fail" | "restart")
//  ctx.progress(done, total)  manual progress for loops you drive yourself
//  ctx.save()                 force a checkpoint now
//  ctx.log(msg)               kept with the job (last 200 lines)
//  ctx.check()                throws when cancelled, paused, timed out or the worker is stopping. Call it in your own loops
//  ctx.signal                 AbortSignal for the same, pass it to fetch/axios
//
//Rules for handlers: they will run again from the checkpoint after a crash, so the work done between
//two checkpoints can repeat. Make per item work idempotent. To fail without retrying, throw an error
//with err.retryable = false.
//
//Storage is one JSON file per job in LONGJOBS_DIR (default <root>/data/longjobs). A job belongs to the
//worker that started it, which is the one that resumes it. Several workers may share NODE_ID and the directory,
//each is told apart by INSTANCE.id() (see helpers/instance.js), and one that finds the jobs of a worker that
//stopped takes them over.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const EventEmitter = require("events");

const num = (v, d) => { const n = parseFloat(v); return isNaN(n) ? d : n; };

const CONCURRENCY = num(process.env.LONGJOBS_CONCURRENCY, 2);
const KEEP_FINISHED_DAYS = num(process.env.LONGJOBS_KEEP_DAYS, 7);
const DEFAULT_TIMEOUT_MS = num(process.env.LONGJOBS_TIMEOUT_MIN, 0) * 60_000;
const HEALTH_WINDOW_MS = num(process.env.LONGJOBS_HEALTH_WINDOW_MIN, 60) * 60_000;   //failures this recent make the health check degraded
const HEALTH_STALL_MS = num(process.env.LONGJOBS_STALL_MIN, 15) * 60_000;             //a running job silent for this long is reported
const BACKOFF_BASE_MS = num(process.env.LONGJOBS_BACKOFF_MS, 2000);
const BACKOFF_MAX_MS = 60_000;
const CHECKPOINT_MS = 1000;       //min gap between disk writes of progress
const ADOPT_MS = 15_000;          //how often to look for the work of a worker that stopped
const MAX_LOGS = 200;
const MAX_ERROR_SAMPLES = 100;

const HANDLERS = new Map();      //type -> {fn, opts}
const JOBS = new Map();          //id -> job (in memory copy of the file)
const RUNTIME = new Map();       //id -> {abort, lastSave, timer, watchdog, abandoned}
const QUEUE = [];                //ids waiting for a free slot
let RUNNING = 0;
let READY = false;
let STOPPING = false;

//status: queued | running | retrying | paused | completed | failed | cancelled
const ACTIVE = ["queued", "running", "retrying"];       //these are put back to work after a restart
const LIVE = [...ACTIVE, "paused"];                     //these are not finished

const events = new EventEmitter();
events.on("error", () => {});

const api = module.exports = {

	events,

	initialize: function() {
		api.resume();
	},

	//Call once the handlers are registered, picks up the jobs left over from before the restart
	resume: function() {
		if(READY) return;
		READY = true;

		fs.mkdirSync(dir(), { recursive: true });
		const resumed = scan([owner()]);
		api.adopt();
		const t = setInterval(() => api.adopt(), ADOPT_MS);
		t.unref();

		//a clean stop only needs to flush, a crash is covered by the checkpoints already on disk
		const stop = () => api.shutdown();
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		console.log("\x1b[32m%s\x1b[0m", `LongJobs ready, resumed ${resumed} job(s)`);
	},

	//Takes over the jobs of workers with the same NODE_ID that are gone, eg. the old process of a pm2 reload, and runs them
	adopt: function() {
		if(STOPPING) return 0;
		let n = 0;
		for(const o of require("./instance").orphans()) {
			try { n += scan([o.id]); } finally { o.release(); }
		}
		if(n) console.log("\x1b[32m%s\x1b[0m", `LongJobs: took over ${n} job(s) from a worker that stopped`);
		return n;
	},

	register: function(type, fn, opts = {}) {
		if(typeof fn !== "function") throw new Error("LONGJOBS.register needs a function");
		HANDLERS.set(type, { fn, opts });

		//a handler registered after resume() (late plugin load) may be what a waiting job needs
		if(READY) pump();
	},

	//The registered job types, remote=true ones may be started by the AppServer
	types: function() {
		return Array.from(HANDLERS, ([type, { opts }]) => ({
			type,
			remote: !!opts.remote,
			maxAttempts: opts.maxAttempts || 3,
			timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			stallMs: opts.stallMs || 0,
			priority: opts.priority || 0
		}));
	},

	//opts: {title, key, maxAttempts, timeoutMs, stallMs, priority}
	//key makes it idempotent, a second start with the same key while the first is not finished returns the first
	start: async function(type, params = {}, opts = {}) {
		if(!READY) api.resume();
		if(!HANDLERS.has(type)) throw new Error(`No longjob handler registered for '${type}'`);

		if(opts.key) {
			for(const j of JOBS.values()) {
				if(j.key === opts.key && LIVE.includes(j.status)) return view(j);
			}
		}

		const h = HANDLERS.get(type).opts;
		const pick = (k, d) => opts[k] ?? h[k] ?? d;
		const job = {
			id: crypto.randomUUID(),
			type,
			title: opts.title || type,
			key: opts.key || null,
			owner: owner(),
			status: "queued",
			priority: pick("priority", 0),
			params,
			state: {},
			progress: { done: 0, total: null, percent: null },
			attempts: 0,
			maxAttempts: pick("maxAttempts", 3),
			timeoutMs: pick("timeoutMs", DEFAULT_TIMEOUT_MS),
			stallMs: pick("stallMs", 0),
			resumed: 0,
			result: null,
			error: null,
			failures: { count: 0, samples: [] },
			logs: [],
			createdAt: Date.now(),
			startedAt: null,
			lastActivity: Date.now(),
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
		if(!job || !LIVE.includes(job.status)) return false;

		const rt = RUNTIME.get(id);
		if(rt && job.status === "running") {
			job.cancelRequested = true;       //the handler stops at its next ctx.check()/each() step
			rt.abort.abort();
			addLog(job, "Cancel requested");
			persist(job);
		} else {
			leaveQueue(job);
			finish(job, "cancelled");
		}
		return true;
	},

	//Holds a job back. A running one stops at its next ctx.check()/each() step and keeps its checkpoint.
	//A paused job stays paused over restarts until unpause()
	pause: function(id) {
		const job = JOBS.get(id);
		if(!job || !ACTIVE.includes(job.status)) return false;

		const rt = RUNTIME.get(id);
		if(rt && job.status === "running") {
			job.pauseRequested = true;
			rt.abort.abort();
			addLog(job, "Pause requested");
		} else {
			leaveQueue(job);
			job.status = "paused";
			addLog(job, "Paused");
		}
		persist(job);
		return true;
	},

	unpause: function(id) {
		const job = JOBS.get(id);
		if(!job || job.status !== "paused") return false;
		job.status = "queued";
		addLog(job, "Unpaused");
		persist(job);
		enqueue(id);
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

	stats: function() {
		const out = { running: RUNNING, queued: QUEUE.length, byStatus: {} };
		for(const j of JOBS.values()) out.byStatus[j.status] = (out.byStatus[j.status] || 0) + 1;
		return out;
	},

	//For the worker health check. Not ok when a job failed lately, a running job went silent,
	//or a waiting job has no handler (a plugin that did not load)
	health: function() {
		const now = Date.now();
		const failedRecent = [], stalled = [], missing = new Set();
		let running = 0, queued = 0, paused = 0;

		for(const j of JOBS.values()) {
			if(j.status === "failed" && j.finishedAt > now - HEALTH_WINDOW_MS) {
				failedRecent.push({ id: j.id, type: j.type, error: j.error && j.error.message, finishedAt: j.finishedAt });
			}
			if(j.status === "running") {
				running++;
				if(now - j.lastActivity > HEALTH_STALL_MS) stalled.push({ id: j.id, type: j.type, silentMs: now - j.lastActivity });
			}
			if(j.status === "paused") paused++;
			if(j.status === "queued" || j.status === "retrying") {
				queued++;
				if(!HANDLERS.has(j.type)) missing.add(j.type);
			}
		}
		return {
			ok: !failedRecent.length && !stalled.length && !missing.size,
			running, queued, paused,
			failedRecent, stalled, missingHandlers: Array.from(missing)
		};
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

function leaveQueue(job) {
	const rt = RUNTIME.get(job.id);
	if(rt) { clearTimeout(rt.timer); RUNTIME.delete(job.id); }
	const i = QUEUE.indexOf(job.id);
	if(i >= 0) QUEUE.splice(i, 1);
}

//Highest priority first, then the oldest. Jobs whose handler is not loaded yet are passed over
function nextInQueue() {
	let best = -1;
	for(let i = 0; i < QUEUE.length; i++) {
		const job = JOBS.get(QUEUE[i]);
		if(!HANDLERS.has(job.type)) continue;
		if(best < 0) { best = i; continue; }
		const b = JOBS.get(QUEUE[best]);
		if(job.priority > b.priority || (job.priority === b.priority && job.createdAt < b.createdAt)) best = i;
	}
	return best;
}

function pump() {
	while(!STOPPING && RUNNING < CONCURRENCY) {
		const i = nextInQueue();
		if(i < 0) return;
		const id = QUEUE.splice(i, 1)[0];
		RUNNING++;
		execute(JOBS.get(id)).finally(() => { RUNNING--; pump(); });
	}
}

async function execute(job) {
	const { fn } = HANDLERS.get(job.type);
	const abort = new AbortController();
	const rt = { abort, lastSave: 0, timer: null, watchdog: null, abandoned: false };
	RUNTIME.set(job.id, rt);

	job.status = "running";
	job.attempts++;
	job.startedAt = job.startedAt || Date.now();
	job.lastActivity = Date.now();
	addLog(job, `Attempt ${job.attempts}/${job.maxAttempts} started`);
	persist(job);

	//The watchdog gives up on an attempt that runs too long or goes silent. A handler that ignores
	//ctx.check() cannot be killed, but the slot is freed and its later calls to ctx are ignored.
	const guard = new Promise((_, reject) => {
		if(!job.timeoutMs && !job.stallMs) return;
		const began = Date.now();
		const every = Math.max(20, Math.min(1000, Math.min(job.timeoutMs || Infinity, job.stallMs || Infinity) / 4));
		rt.watchdog = setInterval(() => {
			const now = Date.now();
			const why = job.timeoutMs && now - began > job.timeoutMs ? `Timed out after ${job.timeoutMs}ms`
				: job.stallMs && now - job.lastActivity > job.stallMs ? `No sign of life for ${job.stallMs}ms` : null;
			if(!why) return;
			clearInterval(rt.watchdog);
			rt.abandoned = true;
			abort.abort();
			reject(new Error(why));
		}, every);
	});
	guard.catch(() => {});

	try {
		const work = Promise.resolve().then(() => fn(makeContext(job, rt)));
		work.catch(() => {});                 //its error is only of interest while it can still win the race
		job.result = (await Promise.race([work, guard])) ?? null;

		job.pauseRequested = false;
		if(job.cancelRequested) return finish(job, "cancelled");
		if(job.progress.total) job.progress = progressOf(job.progress.total, job.progress.total);
		finish(job, "completed");
	} catch(err) {
		if(job.cancelRequested) return finish(job, "cancelled");     //whatever the handler threw while stopping

		if(job.pauseRequested && !rt.abandoned) {
			job.pauseRequested = false;
			job.attempts--;                    //a pause is not a failed attempt
			job.status = "paused";
			addLog(job, "Paused");
			persist(job);
			return;
		}
		if(err && err.code === "LONGJOB_STOP" && STOPPING) {   //worker is stopping: leave it running on disk, the next start resumes it
			job.attempts--;
			persist(job);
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
		clearInterval(rt.watchdog);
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

	try { events.emit(status, view(job)); } catch(e) { console.error("LONGJOBS: event listener failed:", e.message); }
}

// ---------------------------------------------------------------- handler context

function makeContext(job, rt) {
	const stopError = () => Object.assign(new Error("Job stopped"), { code: "LONGJOB_STOP" });
	const alive = () => !rt.abandoned;              //an attempt given up on must not touch the job any more
	const touch = () => { job.lastActivity = Date.now(); };

	const ctx = {
		id: job.id,
		params: job.params,
		state: job.state,
		signal: rt.abort.signal,

		check() {
			if(rt.abort.signal.aborted || STOPPING) throw stopError();
		},

		log(msg) {
			if(!alive()) return;
			touch();
			addLog(job, msg);
		},

		progress(done, total) {
			if(!alive()) return;
			touch();
			job.progress = progressOf(done, total ?? job.progress.total);
			throttledSave(job, rt);
		},

		save() {
			if(!alive()) return;
			touch();
			persist(job);
			rt.lastSave = Date.now();
		},

		//Loop with a checkpoint after every batch. A restart continues at the saved position.
		//The list must give the same items in the same order after a restart. This is checked and the
		//job fails if it changed, unless opts.onChange is "restart", which starts the loop over.
		async each(items, fn, opts = {}) {
			ctx.check();
			const name = opts.name || "default";
			const batchSize = opts.batchSize || 100;
			const concurrency = Math.max(1, opts.concurrency || 1);
			const continueOnError = opts.continueOnError !== false;

			let all = job.state.each || (job.state.each = {});
			if(typeof all.cursor === "number") all = job.state.each = { default: all };    //state of an older version
			const fp = crypto.createHash("sha1")
				.update(JSON.stringify([items.length, items[0], items[items.length >> 1], items[items.length - 1]]))
				.digest("hex");

			let mark = all[name];
			if(mark && mark.fp && (mark.fp !== fp || mark.total !== items.length)) {
				if(opts.onChange !== "restart") {
					throw Object.assign(new Error(
						`The list of each('${name}') is not the same as before the restart (${mark.total} items then, ${items.length} now). ` +
						`Return it in a fixed order, or pass onChange: "restart"`), { retryable: false });
				}
				ctx.log(`List of each('${name}') changed, starting it over`);
				mark = null;
			}
			if(!mark) mark = all[name] = { cursor: 0, total: items.length, fp };

			while(mark.cursor < items.length) {
				const end = Math.min(mark.cursor + batchSize, items.length);
				const batchFailures = [];                 //counted only once the batch is done, a crash re-runs the whole batch

				for(let k = mark.cursor; k < end; k += concurrency) {
					ctx.check();
					const slice = [];
					for(let i = k; i < Math.min(k + concurrency, end); i++) slice.push(i);
					await Promise.all(slice.map(async i => {
						try {
							await fn(items[i], i);
						} catch(err) {
							if(!continueOnError || (err && err.retryable === false)) throw err;     //retryable=false fails the whole job
							batchFailures.push({ index: i, error: err && err.message || String(err) });
						}
						touch();
					}));
				}

				if(!alive()) throw stopError();
				mark.cursor = end;
				job.failures.count += batchFailures.length;
				for(const f of batchFailures) {
					if(job.failures.samples.length < MAX_ERROR_SAMPLES) job.failures.samples.push(f);
				}
				ctx.progress(end, items.length);
				ctx.save();
			}
		}
	};
	return ctx;
}

//Loads the jobs of these owners and puts the unfinished ones back to work. Returns how many were resumed
function scan(ids) {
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
			if(!ids.includes(job.owner)) continue;
			if(job.owner !== nodeID) { job.owner = nodeID; persist(job); }          //taken over from a worker that is gone
	
			if(!LIVE.includes(job.status)) {
				if(job.finishedAt && job.finishedAt < cutoff) fs.rmSync(path.join(dir(), file), { force: true });
				else JOBS.set(job.id, job);
				continue;
			}
			JOBS.set(job.id, job);
	
			if(job.cancelRequested) {                //cancelled while the worker went down
				addLog(job, "Cancelled before the restart finished it");
				finish(job, "cancelled");
				continue;
			}
			if(job.status === "paused" || job.pauseRequested) {
				if(job.pauseRequested) { job.pauseRequested = false; job.attempts = Math.max(0, job.attempts - 1); }
				job.status = "paused";
				persist(job);
				continue;
			}
	
			//a crash counts as an attempt, otherwise a job that kills the worker would be resumed forever
			if(job.status === "running" && job.attempts >= job.maxAttempts) {
				job.error = { message: `Worker went down during each of ${job.attempts} attempts`, at: Date.now() };
				addLog(job, "Not resumed: " + job.error.message);
				finish(job, "failed");
				continue;
			}
	
			//was running (or waiting) when the worker went down, run again from its checkpoint
			job.status = "queued";
			job.resumed = (job.resumed || 0) + 1;
			addLog(job, `Resumed after restart (#${job.resumed}) from checkpoint`);
			persist(job);
			resumed++;
			enqueue(job.id);
		}
	return resumed;
}

// ---------------------------------------------------------------- storage

function dir() {
	return process.env.LONGJOBS_DIR || path.join(LOGIKS_CONFIG.ROOT_PATH, "data", "longjobs");
}

function owner() {
	return require("./instance").id();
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
