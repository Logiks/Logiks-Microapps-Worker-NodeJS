//Scheduled tasks: run something at a time, on an interval or on a cron schedule. They are saved to disk,
//so the schedule survives restarts, and a failing run is retried and recorded.
//
//Three ways to say when (local time of the worker):
//  { cron: "*/15 * * * *" }     5 fields: minute hour day-of-month month day-of-week (lists, ranges, steps)
//  { every: "30m" }             also "45s", "2h", "1d" or milliseconds
//  { at: "2026-12-31T23:00:00Z" }   once
//
//  1. Register the code, once at startup (plugin/controller):
//
//     TASKS.register("reports.daily", async (ctx) => {
//         await buildReport(ctx.params.team, { signal: ctx.signal });
//     }, { maxAttempts: 3, timeoutMs: 10 * 60_000 });
//
//  2. Schedule it, from code:
//
//     TASKS.schedule({ name: "daily-report-sales", handler: "reports.daily", cron: "0 6 * * *", params: { team: "sales" } });
//
//     or without code, in logiks.json (kept in step with the file on every start, removing an entry removes the task):
//
//     "tasks": [ { "name": "daily-report-sales", "handler": "reports.daily", "cron": "0 6 * * *", "params": {"team": "sales"} } ]
//
//  3. Control:  TASKS.list()  TASKS.get(name)  TASKS.runNow(name)  TASKS.enable(name)  TASKS.disable(name)  TASKS.unschedule(name)
//
//Task fields (besides name, handler, params and when):
//  longjob     a LONGJOBS type to start instead of running a handler. The task name is the job key, so a new
//              run is skipped while the last job is still going. Use it when the work takes long.
//  maxAttempts tries per run, with a growing wait between them (default 3)
//  timeoutMs   a run taking longer fails and is retried (default 5 minutes, 0 = none)
//  catchup     what to do with runs missed while the worker was down or crashed in the middle of one:
//              "once" (default) runs it one time now, "skip" waits for the next planned time
//  pauseAfter  disable the task after this many failed runs in a row (default 0 = never)
//  enabled     false keeps it saved but not running
//
//A run that is still going when the next one is due is skipped, never run twice at the same time.
//A handler can run again after a crash, so it should be safe to repeat. Throw an error with
//err.retryable = false to fail the run without retrying.
//
//Stored in one file per worker, <TASKS_DIR or root/data/tasks>/<NODE_ID>.json. Every worker runs
//the tasks it holds, so a task listed in logiks.json runs once on each worker that has that file.

const fs = require("fs");
const path = require("path");

const TICK_MAX_MS = 30_000;          //the timer re-checks at least this often, which also covers clock changes
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const KEEP_DONE_DAYS = 7;            //finished one-time tasks are removed after this
const MAX_HISTORY = 20;

const HANDLERS = new Map();          //name -> {fn, opts}
const TASKS = new Map();             //name -> task
const RUNNING = new Map();           //name -> AbortController
let READY = false;
let STOPPING = false;
let TIMER = null;

const api = module.exports = {

	initialize: function() {
		api.resume();
	},

	//Call after the handlers are registered. Loads saved tasks, syncs logiks.json and starts the clock
	resume: function() {
		if(READY) return;
		READY = true;

		fs.mkdirSync(dir(), { recursive: true });
		try {
			const saved = JSON.parse(fs.readFileSync(file(), "utf8"));
			for(const t of saved.tasks || []) TASKS.set(t.name, t);
		} catch(e) {
			if(e.code !== "ENOENT") console.error("TASKS: could not read saved tasks, starting empty:", e.message);
		}

		syncConfig();

		const now = Date.now();
		let missed = 0;
		for(const t of TASKS.values()) {
			if(t.finishedAt && now - t.finishedAt > KEEP_DONE_DAYS * 86400_000) { TASKS.delete(t.name); continue; }

			if(t.running) {                //the worker went down in the middle of a run
				addHistory(t, { at: t.running.startedAt, trigger: t.running.trigger, status: "interrupted", ms: now - t.running.startedAt, attempts: t.running.attempt });
				t.running = null;
				if(t.catchup !== "skip" && t.enabled) { t.nextRun = now; missed++; continue; }
			}
			if(t.enabled && t.nextRun && t.nextRun <= now) {
				if(t.catchup === "skip" && !t.schedule.at) t.nextRun = computeNext(t, now);
				else missed++;
			}
		}
		save();

		const stop = () => api.shutdown();
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);

		console.log("\x1b[32m%s\x1b[0m", `Tasks ready, ${TASKS.size} scheduled, ${missed} due from the downtime`);
		arm();
	},

	register: function(name, fn, opts = {}) {
		if(typeof fn !== "function") throw new Error("TASKS.register needs a function");
		HANDLERS.set(name, { fn, opts });
		if(READY) arm();                   //a task waiting for this handler can run now
	},

	//Adds or updates a task by name. Updating keeps its history, and its next run unless the time was changed
	schedule: function(def) {
		if(!READY) api.resume();
		const task = build(def, "code");
		TASKS.set(task.name, task);
		save();
		arm();
		return view(task);
	},

	unschedule: function(name) {
		const rt = RUNNING.get(name);
		if(rt) rt.abort();
		const removed = TASKS.delete(name);
		if(removed) save();
		return removed;
	},

	enable: function(name) {
		const t = need(name);
		t.enabled = true;
		t.consecutiveFailures = 0;
		if(!t.nextRun && !t.finishedAt) t.nextRun = computeNext(t, Date.now());
		save();
		arm();
		return view(t);
	},

	disable: function(name) {
		const t = need(name);
		t.enabled = false;
		save();
		return view(t);
	},

	//Runs it now besides its schedule. Returns at once, the result shows in get()
	runNow: function(name) {
		const t = need(name);
		if(RUNNING.has(name)) throw new Error("Task is already running");
		execute(t, "manual");
		return view(t);
	},

	get: function(name) {
		const t = TASKS.get(name);
		return t ? view(t, true) : null;
	},

	list: function() {
		return Array.from(TASKS.values()).sort((a, b) => a.name.localeCompare(b.name)).map(t => view(t));
	},

	//Next run of a when-definition, for checking a cron before saving it
	nextRun: function(when, from = Date.now()) {
		return computeNext({ schedule: parseWhen(when) }, from);
	},

	shutdown: function() {
		if(STOPPING) return;
		STOPPING = true;
		clearTimeout(TIMER);
		for(const abort of RUNNING.values()) abort.abort();     //their running mark stays on disk, the next start sees it as interrupted
	}
};

// ---------------------------------------------------------------- definitions

function build(def, source) {
	if(!def || !def.name) throw new Error("A task needs a name");
	if(!def.handler && !def.longjob) throw new Error(`Task '${def.name}' needs a handler or a longjob`);

	const schedule = parseWhen(def);
	const old = TASKS.get(def.name);
	const sameTime = old && JSON.stringify(old.schedule) === JSON.stringify(schedule);

	const task = {
		name: String(def.name),
		source,
		handler: def.handler || null,
		longjob: def.longjob || null,
		params: def.params || {},
		schedule,
		enabled: def.enabled !== false,
		maxAttempts: def.maxAttempts || 3,
		timeoutMs: def.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		catchup: def.catchup === "skip" ? "skip" : "once",
		pauseAfter: def.pauseAfter || 0,

		nextRun: null,
		running: null,
		runs: old ? old.runs : 0,
		consecutiveFailures: old ? old.consecutiveFailures : 0,
		lastRun: old ? old.lastRun : null,
		history: old ? old.history : [],
		finishedAt: null,
		createdAt: old ? old.createdAt : Date.now(),
		updatedAt: Date.now()
	};
	task.nextRun = sameTime && old.nextRun ? old.nextRun : computeNext(task, Date.now());
	if(sameTime) { task.running = old.running; task.finishedAt = old.finishedAt; }
	return task;
}

//Tasks from logiks.json follow that file: added, changed and removed entries are applied at every start
function syncConfig() {
	const wanted = Array.isArray(LOGIKS_CONFIG.tasks) ? LOGIKS_CONFIG.tasks : [];
	const names = new Set();

	for(const def of wanted) {
		try {
			const task = build(def, "config");
			names.add(task.name);
			TASKS.set(task.name, task);
		} catch(e) {
			console.error("TASKS: skipped bad entry in logiks.json:", e.message);
		}
	}
	for(const t of Array.from(TASKS.values())) {
		if(t.source === "config" && !names.has(t.name)) TASKS.delete(t.name);
	}
}

function parseWhen(def) {
	const given = ["cron", "every", "at"].filter(k => def[k] !== undefined && def[k] !== null);
	if(given.length !== 1) throw new Error("Give exactly one of cron, every or at");

	if(def.cron !== undefined) return { cron: parseCron(def.cron).source };
	if(def.every !== undefined) {
		const ms = parseDuration(def.every);
		if(!(ms >= 1000)) throw new Error(`'every' must be at least 1 second: ${def.every}`);
		return { every: ms };
	}
	const at = Date.parse(def.at);
	if(isNaN(at)) throw new Error(`Bad 'at' time: ${def.at}`);
	return { at };
}

function parseDuration(v) {
	if(typeof v === "number") return v;
	const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(String(v).trim());
	if(!m) throw new Error(`Bad duration: ${v}`);
	return Math.round(parseFloat(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]]);
}

// ---------------------------------------------------------------- cron

const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];    //minute hour dom month dow
const CRON_CACHE = new Map();

function parseCron(expr) {
	const source = String(expr).trim().replace(/\s+/g, " ");
	if(CRON_CACHE.has(source)) return CRON_CACHE.get(source);

	const parts = source.split(" ");
	if(parts.length !== 5) throw new Error(`Cron needs 5 fields (minute hour day month weekday): ${expr}`);

	const sets = parts.map((part, i) => {
		const [lo, hi] = CRON_RANGES[i];
		const set = new Set();
		for(const item of part.split(",")) {
			const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
			if(!m) throw new Error(`Bad cron field '${part}' in: ${expr}`);
			const step = m[2] ? parseInt(m[2], 10) : 1;
			if(step < 1) throw new Error(`Bad cron step in: ${expr}`);
			let from = lo, to = hi;
			if(m[1] !== "*") {
				[from, to] = m[1].split("-").map(Number);
				if(to === undefined) to = m[2] ? hi : from;       //"5/10" means 5 to the end, stepping
			}
			if(from < lo || to > hi || from > to) throw new Error(`Cron value out of range '${item}' in: ${expr}`);
			for(let v = from; v <= to; v += step) set.add(i === 4 && v === 7 ? 0 : v);
		}
		return set;
	});

	const result = {
		source, minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow: sets[4],
		domAny: parts[2] === "*", dowAny: parts[4] === "*"
	};
	CRON_CACHE.set(source, result);
	return result;
}

//First matching minute after `from`. Jumps over whole months/days/hours that cannot match
function nextCron(expr, from) {
	const c = parseCron(expr);
	const d = new Date(from);
	d.setSeconds(0, 0);
	d.setMinutes(d.getMinutes() + 1);

	const limit = from + 5 * 366 * 86400_000;           //eg. "0 0 30 2 *" never happens
	while(d.getTime() < limit) {
		if(!c.month.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }

		//with both day fields restricted a day matches when either does, like standard cron
		const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
		const dayOk = (!c.domAny && !c.dowAny) ? (domOk || dowOk) : (domOk && dowOk);
		if(!dayOk) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }

		if(!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
		if(!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1, 0, 0); continue; }
		return d.getTime();
	}
	return null;
}

function computeNext(task, from) {
	const s = task.schedule;
	if(s.at) return task.finishedAt ? null : s.at;
	if(s.every) return from + s.every;
	return nextCron(s.cron, from);
}

// ---------------------------------------------------------------- clock

//One timer, set for the earliest due time (never longer than TICK_MAX_MS)
function arm() {
	if(STOPPING || !READY) return;
	clearTimeout(TIMER);

	const now = Date.now();
	let wait = TICK_MAX_MS;
	for(const t of TASKS.values()) {
		if(t.enabled && t.nextRun) wait = Math.min(wait, Math.max(0, t.nextRun - now));
	}
	TIMER = setTimeout(tick, wait);
	TIMER.unref();                    //the timer alone must not keep the process alive
}

function tick() {
	const now = Date.now();
	for(const t of TASKS.values()) {
		if(!t.enabled || !t.nextRun || t.nextRun > now) continue;

		if(RUNNING.has(t.name)) {         //last run still going, skip this one
			addHistory(t, { at: t.nextRun, trigger: "schedule", status: "skipped", ms: 0, attempts: 0, error: "Previous run still going" });
			t.nextRun = computeNext(t, now);
			save();
			continue;
		}
		if(!canRun(t)) continue;          //handler not loaded yet, check again next tick
		execute(t, "schedule");
	}
	arm();
}

function canRun(t) {
	return t.longjob ? !!global.LONGJOBS : HANDLERS.has(t.handler);
}

// ---------------------------------------------------------------- running

async function execute(task, trigger) {
	const startedAt = Date.now();
	const scheduledFor = task.nextRun || startedAt;
	const abort = new AbortController();
	RUNNING.set(task.name, abort);

	//move the schedule on before the run, so a crash cannot make it repeat on every restart
	if(trigger === "schedule") task.nextRun = task.schedule.at ? null : computeNext(task, startedAt);
	task.running = { startedAt, trigger, attempt: 0 };
	save();

	let status = "ok", error = null;
	try {
		await withRetries(task, abort, scheduledFor);
	} catch(err) {
		if(STOPPING) return;                          //worker is stopping, the mark on disk tells the next start
		if(abort.signal.aborted && !TASKS.has(task.name)) return;       //removed while running
		status = "failed";
		error = err && err.message || String(err);
	}

	const attempts = task.running ? task.running.attempt : 0;
	task.running = null;
	RUNNING.delete(task.name);
	task.runs++;
	task.lastRun = { at: startedAt, status, ms: Date.now() - startedAt, attempts, error };
	addHistory(task, { at: startedAt, trigger, status, ms: task.lastRun.ms, attempts, error });

	task.consecutiveFailures = status === "ok" ? 0 : task.consecutiveFailures + 1;
	if(status === "failed") console.error(`TASKS: '${task.name}' failed after ${attempts} attempt(s): ${error}`);
	if(task.pauseAfter && task.consecutiveFailures >= task.pauseAfter) {
		task.enabled = false;
		console.error(`TASKS: '${task.name}' paused after ${task.consecutiveFailures} failed runs in a row`);
	}
	if(task.schedule.at && trigger === "schedule") task.finishedAt = Date.now();
	if(!task.nextRun && !task.schedule.at) task.nextRun = computeNext(task, Date.now());

	save();
	arm();
}

async function withRetries(task, abort, scheduledFor) {
	for(let attempt = 1; ; attempt++) {
		task.running.attempt = attempt;
		try {
			return await runOnce(task, abort, scheduledFor, attempt);
		} catch(err) {
			const retry = attempt < task.maxAttempts && !(err && err.retryable === false) && !abort.signal.aborted && !STOPPING;
			if(!retry) throw err;
			await sleep(Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_MAX_MS), abort.signal);
		}
	}
}

function runOnce(task, abort, scheduledFor, attempt) {
	if(task.longjob) {
		return LONGJOBS.start(task.longjob, task.params, { key: task.name, title: task.name });   //returns the running job if there is one
	}

	const { fn } = HANDLERS.get(task.handler) || {};
	if(!fn) throw Object.assign(new Error(`No handler registered for '${task.handler}'`), { retryable: false });

	const ctx = {
		name: task.name,
		params: task.params,
		attempt,
		scheduledFor,
		signal: abort.signal,
		log: msg => console.log(`TASKS[${task.name}]`, msg)
	};

	const work = Promise.resolve().then(() => fn(ctx));
	if(!task.timeoutMs) return work;

	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out after ${task.timeoutMs}ms`)), task.timeoutMs);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function sleep(ms, signal) {
	return new Promise(resolve => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
	});
}

// ---------------------------------------------------------------- storage

function dir() {
	return process.env.TASKS_DIR || path.join(LOGIKS_CONFIG.ROOT_PATH, "data", "tasks");
}

function file() {
	return path.join(dir(), `${process.env.NODE_ID || "default"}.json`);
}

//temp file then rename, so a crash never leaves a half written file
function save() {
	try {
		const f = file();
		fs.writeFileSync(f + ".tmp", JSON.stringify({ tasks: Array.from(TASKS.values()) }));
		fs.renameSync(f + ".tmp", f);
	} catch(e) {
		console.error("TASKS: could not save tasks:", e.message);
	}
}

function need(name) {
	const t = TASKS.get(name);
	if(!t) throw new Error(`No task named '${name}'`);
	return t;
}

function addHistory(task, entry) {
	task.history.push(entry);
	if(task.history.length > MAX_HISTORY) task.history.splice(0, task.history.length - MAX_HISTORY);
}

function view(task, full = false) {
	const { history, params, ...summary } = task;
	summary.isRunning = RUNNING.has(task.name);
	return full ? { ...summary, params, history } : summary;
}
