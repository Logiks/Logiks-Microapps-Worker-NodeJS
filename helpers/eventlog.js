//A saved list of what happened on this worker: long jobs that failed or finished, tasks that failed or
//paused, the worker starting. Without it those events are gone the moment they are sent.
//Read through the worker.events service, EVENTLOG.list() in code.
//
//  EVENTLOG.record("jobs.failed", { subject: "crm.recalculate", message: "boom" }, "error")
//  EVENTLOG.list({ level: "error", afterId: 120, limit: 50 })
//
//Keeps the last EVENTLOG_MAX (1000) events in <EVENTLOG_DIR or root/data/events>/<INSTANCE.id()>.json (NODE_ID for a single worker), so the list
//survives restarts. Ids go up by one for ever, a client that remembers the last id it saw asks for afterId.

const fs = require("fs");
const path = require("path");

const MAX = parseInt(process.env.EVENTLOG_MAX || "1000", 10);
const SAVE_DELAY_MS = 500;

let EVENTS = [];
let SEQ = 0;
let LOADED = false;
let TIMER = null;
let DIRTY = false;

const api = module.exports = {

	//level: "info" | "warn" | "error". data: small plain object, no params or secrets
	record: function(type, data = {}, level = "info") {
		load();
		const entry = { id: ++SEQ, at: Date.now(), type, level, ...data };
		EVENTS.push(entry);
		if(EVENTS.length > MAX) EVENTS.splice(0, EVENTS.length - MAX);
		scheduleSave();
		return entry;
	},

	//Newest first. afterId: only events newer than that id. since: only events at or after that time (ms).
	//type matches the start too: "jobs" gives all jobs.* events
	list: function({ type, level, afterId, since, limit = 100 } = {}) {
		load();
		const out = [];
		for(let i = EVENTS.length - 1; i >= 0 && out.length < limit; i--) {
			const e = EVENTS[i];
			if(afterId !== undefined && e.id <= afterId) break;          //ids only grow, nothing older can match
			if(since !== undefined && e.at < since) break;
			if(level && e.level !== level) continue;
			if(type && e.type !== type && !e.type.startsWith(type + ".")) continue;
			out.push(e);
		}
		return { total: EVENTS.length, lastId: SEQ, events: out };
	},

	//Write now, also called when the process exits
	flush: function() {
		clearTimeout(TIMER);
		if(!DIRTY) return;
		try {
			const f = file();
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f + ".tmp", JSON.stringify({ seq: SEQ, events: EVENTS }));
			fs.renameSync(f + ".tmp", f);
			DIRTY = false;
		} catch(e) {
			console.error("EVENTLOG: could not save:", e.message);
		}
	}
};

function dir() {
	return process.env.EVENTLOG_DIR || path.join(LOGIKS_CONFIG.ROOT_PATH, "data", "events");
}

function file() {
	return path.join(dir(), `${require("./instance").id()}.json`);
}

function load() {
	if(LOADED) return;
	LOADED = true;
	try {
		const saved = JSON.parse(fs.readFileSync(file(), "utf8"));
		EVENTS = saved.events || [];
		SEQ = saved.seq || 0;
	} catch(e) {
		if(e.code !== "ENOENT") {              //keep the unreadable file, the next save would overwrite it
			try { fs.renameSync(file(), `${file()}.corrupt-${Date.now()}`); } catch(_) {}
			console.error("EVENTLOG: could not read the saved events, starting empty:", e.message);
		}
	}
	process.on("exit", api.flush);               //the worker ends with process.exit, which runs this
}

function scheduleSave() {
	DIRTY = true;
	if(TIMER) return;
	TIMER = setTimeout(() => { TIMER = null; api.flush(); }, SAVE_DELAY_MS);
	TIMER.unref();
}
