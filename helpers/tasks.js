//Scheduled tasks: run something at a time, on an interval or on a cron schedule. They are saved to disk,
//so the schedule survives restarts, and a failing run is retried and recorded.
//Guide: docs/Readme_tasks.md
//
//Three ways to say when:
//  { cron: "*/15 * * * *" }     5 fields: minute hour day-of-month month day-of-week (lists, ranges, steps)
//  { every: "30m" }             also "45s", "2h", "1d" or milliseconds
//  { at: "2026-12-31T23:00:00Z" }   once
//Cron runs in the local time of the worker, or in the time zone given as tz: "Asia/Kolkata".
//
//  1. Register the code, once at startup (plugin/controller):
//
//     TASKS.register("reports.daily", async (ctx) => {
//         await buildReport(ctx.params.team, { signal: ctx.signal });
//     }, { maxAttempts: 3, timeoutMs: 10 * 60_000 });
//
//  2. Schedule it, from code:
//
//     TASKS.schedule({ name: "daily-report-sales", handler: "reports.daily", cron: "0 6 * * *", tz: "Asia/Kolkata", params: { team: "sales" } });
//
//     or without code, in the "tasks" list of logiks.json of the worker or of a plugin (kept in step with the
//     file on every start, removing an entry removes the task. Plugin tasks are named <plugin>:<name>):
//
//     "tasks": [ { "name": "daily-report-sales", "handler": "reports.daily", "cron": "0 6 * * *", "params": {"team": "sales"} } ]
//
//  3. Control:  list() get(name) runNow(name) enable(name) disable(name) unschedule(name) health() handlers()
//
//  4. Get told:  TASKS.events.on("failed" | "paused", (info) => ...)
//
//Task fields (besides name, handler, params and when). Handler options given to register() are the defaults:
//  longjob     a LONGJOBS type to start instead of running a handler. The task name is the job key, so a new
//              run is skipped while the last job is still going. Use it when the work takes long.
//  maxAttempts tries per run, with a growing wait between them (default 3)
//  timeoutMs   a run taking longer fails and is retried, its ctx.signal is aborted (default 5 minutes, 0 = none)
//  catchup     what to do with runs missed while the worker was down or crashed in the middle of one:
//              "once" (default) runs it one time now, "skip" waits for the next planned time
//  pauseAfter  disable the task after this many failed runs in a row (default 0 = never)
//  singleton   true: with several workers holding the same task, only one of them runs each time. Needs
//              Redis, see TASKS_LOCK_REDIS in the guide
//  enabled     false keeps it saved but not running
//  remote      register() only. true lets the AppServer schedule this handler through worker.tasks.schedule
//
//A run that is still going when the next one is due is skipped, never run twice at the same time.
//A handler can run again after a crash, so it should be safe to repeat. Throw an error with
//err.retryable = false to fail the run without retrying.
//
//Stored in one file per worker, <TASKS_DIR or root/data/tasks>/<INSTANCE.id()>.json, which is NODE_ID for a single worker
//(see helpers/instance.js). The tasks of a worker that stopped are taken over by one that is running.

const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");

const num = (v, d) => { const n = parseFloat(v); return isNaN(n) ? d : n; };

const TICK_MAX_MS = 30_000;          //the timer re-checks at least this often, which also covers clock changes
const BACKOFF_BASE_MS = num(process.env.TASKS_BACKOFF_MS, 2000);
const BACKOFF_MAX_MS = 60_000;
const ADOPT_MS = 15_000;            //how often to look for the tasks of a worker that stopped
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const KEEP_DONE_DAYS = 7;            //finished one-time tasks are removed after this
const MAX_HISTORY = 20;
const LATE_MS = Math.max(60_000, 2 * TICK_MAX_MS);       //an enabled task this much past its time is reported by health()
const LOCK_TIMEOUT_MS = 3000;

const HANDLERS = new Map();          //name -> {fn, opts}
const TASKS = new Map();             //name -> task
const RUNNING = new Map();           //name -> AbortController
let READY = false;
let STOPPING = false;
let TIMER = null;
let LOCK;                            //redis client for singleton tasks. undefined: not looked at yet, null: none

const events = new EventEmitter();
events.on("error", () => {});

const api = module.exports = {

	events,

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
			if(e.code !== "ENOENT") {              //keep the unreadable file, the next save would overwrite it
				const bad = `${file()}.corrupt-${Date.now()}`;
				try { fs.renameSync(file(), bad); } catch(_) {}
				console.error(`TASKS: could not read saved tasks (${e.message}), starting empty. Old file kept as ${bad}`);
			}
		}

		syncConfig();

		const missed = recover(Array.from(TASKS.values()));
		api.adopt();
		const t = setInterval(() => api.adopt(), ADOPT_MS);
		t.unref();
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

	//The registered handlers, remote=true ones may be scheduled by the AppServer
	handlers: function() {
		return Array.from(HANDLERS, ([name, { opts }]) => ({ name, remote: !!opts.remote }));
	},

	//Adds or updates a task by name. Updating keeps its history, and its next run unless the time was changed.
	//source is who owns it: "code" (default), "remote" (scheduled by the AppServer)
	schedule: function(def, source = "code") {
		if(!READY) api.resume();
		const task = build(def, source);
		const old = TASKS.get(task.name);

		if(old && RUNNING.has(old.name)) {
			//a run is going on with the old object, change it in place so its result is not lost
			const keep = ["running", "runs", "consecutiveFailures", "lastRun", "history", "createdAt", "finishedAt"];
			for(const k of Object.keys(task)) if(!keep.includes(k)) old[k] = task[k];
		} else {
			TASKS.set(task.name, task);
		}
		save();
		arm();
		return view(TASKS.get(task.name));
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
		t.pausedBy = null;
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

	//Next run of a when-definition ({cron, tz}), for checking a cron before saving it
	nextRun: function(when, from = Date.now()) {
		return computeNext({ schedule: parseWhen(when) }, from);
	},

	//For the worker health check. Not ok when a task is failing, paused itself, is late, or has no handler
	health: function() {
		const now = Date.now();
		const failing = [], paused = [], late = [], missing = [];

		for(const t of TASKS.values()) {
			if(!t.enabled) {
				if(t.pausedBy === "failures") paused.push({ name: t.name, failures: t.consecutiveFailures, error: t.lastRun && t.lastRun.error });
				continue;
			}
			if(t.lastRun && t.lastRun.status === "failed") failing.push({ name: t.name, since: t.lastRun.at, failures: t.consecutiveFailures, error: t.lastRun.error });
			if(!canRun(t)) missing.push({ name: t.name, handler: t.handler });
			else if(t.nextRun && t.nextRun < now - LATE_MS && !RUNNING.has(t.name)) late.push({ name: t.name, lateMs: now - t.nextRun });
		}
		return {
			ok: !failing.length && !paused.length && !late.length && !missing.length,
			total: TASKS.size, running: RUNNING.size,
			failing, paused, late, missingHandlers: missing
		};
	},

	//Read the tasks of logiks.json and of the plugins again, eg. after a plugin was reloaded
	syncConfig: function() {
		if(!READY) return;
		syncConfig();
		save();
		arm();
	},

	//Use this redis client (anything with set(key, value, "PX", ms, "NX")) for singleton tasks instead of the default
	useLockClient: function(client) {
		if(LOCK && LOCK !== client && typeof LOCK.disconnect === "function") try { LOCK.disconnect(); } catch(_) {}      //the one we made ourselves
		LOCK = client;
	},

	//Takes over the saved tasks of workers with the same NODE_ID that are gone, eg. the old process of a pm2 reload.
	//A task this worker already has under that name stays as it is (the ones from logiks.json are on every worker)
	adopt: function() {
		if(STOPPING || !READY) return 0;
		let n = 0;
		for(const o of require("./instance").orphans()) {
			try {
				const f = path.join(dir(), `${o.id}.json`);
				let saved;
				try { saved = JSON.parse(fs.readFileSync(f, "utf8")); } catch(e) { if(e.code !== "ENOENT") console.error(`TASKS: could not read ${f}, left in place:`, e.message); continue; }

				const taken = (saved.tasks || []).filter(t => !TASKS.has(t.name));
				for(const t of taken) TASKS.set(t.name, t);
				recover(taken);
				n += taken.length;
				save();                                  //ours first, only then the old file may go
				fs.rmSync(f, { force: true });
			} finally { o.release(); }
		}
		if(n) { console.log("\x1b[32m%s\x1b[0m", `Tasks: took over ${n} task(s) from a worker that stopped`); arm(); }
		return n;
	},

	shutdown: function() {
		if(STOPPING) return;
		STOPPING = true;
		clearTimeout(TIMER);
		for(const abort of RUNNING.values()) abort.abort();     //their running mark stays on disk, the next start sees it as interrupted
		if(LOCK && typeof LOCK.disconnect === "function") try { LOCK.disconnect(); } catch(_) {}
	}
};

// ---------------------------------------------------------------- definitions

function build(def, source) {
	if(!def || !def.name) throw new Error("A task needs a name");
	if(!def.handler && !def.longjob) throw new Error(`Task '${def.name}' needs a handler or a longjob`);

	const schedule = parseWhen(def);
	const old = TASKS.get(def.name);
	const sameTime = old && JSON.stringify(old.schedule) === JSON.stringify(schedule);
	const h = (HANDLERS.get(def.handler) || {}).opts || {};       //what register() gave as defaults
	const pick = (k, d) => def[k] ?? h[k] ?? d;

	const task = {
		name: String(def.name),
		source,
		handler: def.handler || null,
		longjob: def.longjob || null,
		params: def.params || {},
		schedule,
		enabled: def.enabled !== false,
		singleton: !!def.singleton,
		maxAttempts: pick("maxAttempts", 3),
		timeoutMs: pick("timeoutMs", DEFAULT_TIMEOUT_MS),
		catchup: pick("catchup", "once") === "skip" ? "skip" : "once",
		pauseAfter: pick("pauseAfter", 0),

		nextRun: null,
		running: null,
		pausedBy: null,                //set when it paused itself from failures, not kept over a re-schedule or restart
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

//Tasks from logiks.json (the worker's and the plugins') follow those files: added, changed and removed entries are applied at every start
function syncConfig() {
	const wanted = [];
	for(const def of Array.isArray(LOGIKS_CONFIG.tasks) ? LOGIKS_CONFIG.tasks : []) wanted.push({ def, source: "config" });

	try {
		if(global.PLUGINS && typeof PLUGINS.listPluginFolders === "function") {
			for(const plugin of PLUGINS.listPluginFolders()) {
				const config = PLUGINS.getConfig(plugin);
				for(const def of config && Array.isArray(config.tasks) ? config.tasks : []) {
					if(def && def.name) wanted.push({ def: { ...def, name: `${plugin}:${def.name}` }, source: `plugin:${plugin}` });
				}
			}
		}
	} catch(e) {
		console.error("TASKS: could not read the plugin tasks:", e.message);
	}

	const names = new Set();
	for(const { def, source } of wanted) {
		try {
			const task = build(def, source);
			names.add(task.name);
			TASKS.set(task.name, task);
		} catch(e) {
			console.error(`TASKS: skipped bad task entry (${source}):`, e.message);
		}
	}
	for(const t of Array.from(TASKS.values())) {
		if((t.source === "config" || t.source.startsWith("plugin:")) && !names.has(t.name)) TASKS.delete(t.name);
	}
}

function parseWhen(def) {
	const given = ["cron", "every", "at"].filter(k => def[k] !== undefined && def[k] !== null);
	if(given.length !== 1) throw new Error("Give exactly one of cron, every or at");

	if(def.cron !== undefined) {
		const tz = def.tz || undefined;
		if(tz) {
			try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); }
			catch(e) { throw new Error(`Unknown time zone: ${tz}`); }
		}
		return { cron: parseCron(def.cron).source, tz };
	}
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

// Wall clock of a time zone <-> epoch. Done with Intl so any zone works, with its daylight saving.
const DTF_CACHE = new Map();

function wallOf(ms, tz) {
	let f = DTF_CACHE.get(tz || "");
	if(!f) {
		f = new Intl.DateTimeFormat("en-US", {
			timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric"
		});
		DTF_CACHE.set(tz || "", f);
	}
	const p = {};
	for(const x of f.formatToParts(ms)) p[x.type] = +x.value;
	return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute);       //the wall clock, written as if it were UTC
}

function offsetAt(ms, tz) {
	return wallOf(ms, tz) - Math.floor(ms / 60_000) * 60_000;
}

//The instant at which the zone's clock shows `naive` (a wall time written as UTC).
//A time that does not exist (clock moved forward over it) gives the instant just after the gap
function wallToEpoch(naive, tz) {
	const t1 = naive - offsetAt(naive, tz);
	const t2 = naive - offsetAt(t1, tz);
	for(const t of [t2, t1]) if(wallOf(t, tz) === naive) return t;
	return Math.max(t1, t2);
}

//First matching minute after `from`. Walks the wall clock and jumps over whole months/days/hours that cannot match
function nextCron(expr, from, tz) {
	const c = parseCron(expr);
	let n = wallOf(from, tz) + 60_000;
	const limit = n + 5 * 366 * 86400_000;           //eg. "0 0 30 2 *" never happens

	while(n < limit) {
		const d = new Date(n);
		const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate(), h = d.getUTCHours(), mi = d.getUTCMinutes();

		if(!c.month.has(mo + 1)) { n = Date.UTC(y, mo + 1, 1); continue; }

		//with both day fields restricted a day matches when either does, like standard cron
		const domOk = c.dom.has(day), dowOk = c.dow.has(d.getUTCDay());
		const dayOk = (!c.domAny && !c.dowAny) ? (domOk || dowOk) : (domOk && dowOk);
		if(!dayOk) { n = Date.UTC(y, mo, day + 1); continue; }

		if(!c.hour.has(h)) { n = Date.UTC(y, mo, day, h + 1); continue; }
		if(!c.minute.has(mi)) { n += 60_000; continue; }

		const at = wallToEpoch(n, tz);
		if(at > from) return at;
		n += 60_000;                                  //the repeated hour when the clock moves back
	}
	return null;
}

function computeNext(task, from) {
	const s = task.schedule;
	if(s.at) return task.finishedAt ? null : s.at;
	if(s.every) return from + s.every;
	return nextCron(s.cron, from, s.tz);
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

	try {
		//move the schedule on before the run, so a crash cannot make it repeat on every restart
		if(trigger === "schedule") task.nextRun = task.schedule.at ? null : computeNext(task, startedAt);

		if(trigger === "schedule" && task.singleton && !(await claim(task, scheduledFor))) {
			addHistory(task, { at: scheduledFor, trigger, status: "skipped", ms: 0, attempts: 0, error: "Run by another worker" });
			if(task.schedule.at) task.finishedAt = Date.now();
			save();
			return;
		}

		task.running = { startedAt, trigger, attempt: 0 };
		save();

		let status = "ok", error = null;
		try {
			await withRetries(task, abort, scheduledFor);
		} catch(err) {
			if(STOPPING) return;                          //worker is stopping, the mark on disk tells the next start
			if(abort.signal.aborted && TASKS.get(task.name) !== task) return;       //removed while running
			status = "failed";
			error = err && err.message || String(err);
		}

		const attempts = task.running ? task.running.attempt : 0;
		task.running = null;
		task.runs++;
		task.lastRun = { at: startedAt, status, ms: Date.now() - startedAt, attempts, error };
		addHistory(task, { at: startedAt, trigger, status, ms: task.lastRun.ms, attempts, error });

		task.consecutiveFailures = status === "ok" ? 0 : task.consecutiveFailures + 1;
		if(status === "failed") {
			console.error(`TASKS: '${task.name}' failed after ${attempts} attempt(s): ${error}`);
			notify("failed", { task: task.name, error, attempts, failures: task.consecutiveFailures });
		}
		if(task.pauseAfter && task.consecutiveFailures >= task.pauseAfter && task.enabled) {
			task.enabled = false;
			task.pausedBy = "failures";
			console.error(`TASKS: '${task.name}' paused after ${task.consecutiveFailures} failed runs in a row`);
			notify("paused", { task: task.name, error, failures: task.consecutiveFailures });
		}
		if(task.schedule.at && trigger === "schedule") task.finishedAt = Date.now();
		if(!task.nextRun && !task.schedule.at) task.nextRun = computeNext(task, Date.now());

		save();
	} finally {
		if(RUNNING.get(task.name) === abort) RUNNING.delete(task.name);
		arm();
	}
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
			if(abort.signal.aborted || STOPPING) throw err;       //stopped or removed while waiting
		}
	}
}

function runOnce(task, abort, scheduledFor, attempt) {
	if(task.longjob) {
		return LONGJOBS.start(task.longjob, task.params, { key: task.name, title: task.name });   //returns the running job if there is one
	}

	const { fn } = HANDLERS.get(task.handler) || {};
	if(!fn) throw Object.assign(new Error(`No handler registered for '${task.handler}'`), { retryable: false });

	//every attempt has its own signal, so a timed out attempt is told to stop before the next one starts
	const attemptAbort = new AbortController();
	const link = () => attemptAbort.abort();
	abort.signal.addEventListener("abort", link, { once: true });

	const ctx = {
		name: task.name,
		params: task.params,
		attempt,
		scheduledFor,
		signal: attemptAbort.signal,
		log: msg => console.log(`TASKS[${task.name}]`, msg)
	};

	const work = Promise.resolve().then(() => fn(ctx));
	let timer;
	const racers = [work];
	if(task.timeoutMs) {
		racers.push(new Promise((_, reject) => {
			timer = setTimeout(() => {
				attemptAbort.abort();
				reject(new Error(`Timed out after ${task.timeoutMs}ms`));
			}, task.timeoutMs);
		}));
	}
	return Promise.race(racers).finally(() => {
		clearTimeout(timer);
		abort.signal.removeEventListener("abort", link);
	});
}

function sleep(ms, signal) {
	return new Promise(resolve => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
	});
}

function notify(name, info) {
	try { events.emit(name, info); } catch(e) { console.error("TASKS: event listener failed:", e.message); }
}

// ---------------------------------------------------------------- one worker only (singleton tasks)

function lockClient() {
	if(LOCK !== undefined) return LOCK;

	const url = process.env.TASKS_LOCK_REDIS || (/^rediss?:\/\//.test(process.env.TRANSPORTER || "") ? process.env.TRANSPORTER : null);
	if(!url) {
		LOCK = null;
		console.error("TASKS: singleton tasks need Redis (set TASKS_LOCK_REDIS or use a redis TRANSPORTER). Running them on every worker");
		return LOCK;
	}
	try {
		const Redis = require("ioredis");
		LOCK = new Redis(url, { maxRetriesPerRequest: 1 });
		LOCK.on("error", () => {});
	} catch(e) {
		LOCK = null;
		console.error("TASKS: could not connect to Redis for singleton tasks:", e.message);
	}
	return LOCK;
}

//Every worker that finds the task due tries to write the same key, the one that gets it runs it.
//A cron run is one key per planned time. An interval or one-time task has one key that lasts most of the interval,
//as the workers do not tick at the same moment. If Redis cannot be reached the task runs anyway, a missed run is worse than a double one.
async function claim(task, scheduledFor) {
	const client = lockClient();
	if(!client) return true;

	const s = task.schedule;
	const base = `logiks:tasks:${process.env.NAMESPACE || "default"}:${task.name}`;
	const [key, ttl] = s.cron ? [`${base}:${scheduledFor}`, 86400_000]
		: s.every ? [`${base}:every`, Math.max(1000, Math.floor(s.every * 0.8))]
		: [`${base}:at`, 7 * 86400_000];

	try {
		const got = await Promise.race([
			client.set(key, require("./instance").id(), "PX", ttl, "NX"),
			new Promise((_, reject) => setTimeout(() => reject(new Error("lock timed out")), LOCK_TIMEOUT_MS).unref())
		]);
		return got === "OK";
	} catch(e) {
		console.error(`TASKS: could not check the lock of '${task.name}', running it:`, e.message);
		return true;
	}
}

//What a start does with tasks it loaded: drop old finished ones, mark a run cut short, and say what is due. Returns how many are due
function recover(list) {
	const now = Date.now();
	let missed = 0;
	for(const t of list) {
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
	return missed;
}

// ---------------------------------------------------------------- storage

function dir() {
	return process.env.TASKS_DIR || path.join(LOGIKS_CONFIG.ROOT_PATH, "data", "tasks");
}

function file() {
	return path.join(dir(), `${require("./instance").id()}.json`);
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
