// The settings the AppServer sets for this worker (see lib/workerconfig.js for which ones can be set).
//
//   at start       the last settings received are put in process.env before anything reads them (loadCached),
//                  so a worker which starts while the AppServer is away still has them
//   registered     the settings are fetched (system.workerConfig) and applied
//   heartbeat      the AppServer answers with the revision it wants this worker to run, a different one is fetched
//
// A setting which is taken away goes back to what .env gave it. Set WORKER_REMOTE_CONFIG=false to ignore the AppServer.
// A value the worker cannot accept is refused here again, whatever the AppServer sent.

"use strict";

const fs = require("fs");
const path = require("path");
const WC = require("./workerconfig");

const ORIGINAL = new Map();        // key -> what .env had (undefined when nothing), before the first change
let applied = { rev: "", values: {}, appliedAt: 0, restartRequired: [], rejected: {} };
const started = {};                // what process.env had for the restart keys when this process started

const enabled = () => process.env.WORKER_REMOTE_CONFIG !== "false";
const cacheFile = () => path.join(process.env.WORKER_ROOT || path.resolve(__dirname, ".."), "data", "config", "remote.json");

function setEnv(key, value) {
	if (!ORIGINAL.has(key)) ORIGINAL.set(key, process.env[key]);
	process.env[key] = WC.toEnv(value);
}

// Puts the settings in process.env. Returns what changed, and what needs a restart
function apply(values, rev) {
	const { accepted, rejected } = WC.sanitize(values);

	// taken away: back to .env
	for (const key of Object.keys(applied.values)) {
		if (!(key in accepted) && ORIGINAL.has(key)) {
			if (ORIGINAL.get(key) === undefined) delete process.env[key]; else process.env[key] = ORIGINAL.get(key);
			ORIGINAL.delete(key);
		}
	}
	for (const [key, value] of Object.entries(accepted)) setEnv(key, value);

	// a restart key is read once at start, so it only counts when it is not what the process started with
	const restartRequired = Object.keys(WC.KEYS).filter(k => WC.KEYS[k].restart && String(process.env[k] ?? "") !== String(started[k] ?? ""));

	applied = { rev: rev || WC.revision(accepted), values: accepted, appliedAt: Date.now(), restartRequired, rejected };
	return applied;
}

// Before the helpers load: the last settings received
function loadCached() {
	const remember = () => { for (const k of Object.keys(WC.KEYS)) if (WC.KEYS[k].restart) started[k] = process.env[k]; };
	if (!enabled()) { remember(); return null; }

	try {
		const saved = JSON.parse(fs.readFileSync(cacheFile(), "utf8"));
		const result = apply(saved.values, saved.rev);
		remember();                       // what this process starts with
		applied.restartRequired = [];
		return result;
	} catch (e) {
		remember();
		return null;
	}
}

function save(values, rev) {
	try {
		const file = cacheFile();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file + ".tmp", JSON.stringify({ rev, values }), { mode: 0o600 });
		fs.renameSync(file + ".tmp", file);
	} catch (e) { /* the settings are in use anyway, only the next start loses them */ }
}

// Fetches and applies. Never throws: a worker which cannot get its settings runs with what it has
async function sync(broker) {
	if (!enabled()) return null;
	try {
		const got = await broker.call("system.workerConfig", { nodeID: broker.nodeID }, { timeout: 5000, retries: 0 });
		if (!got || typeof got.values !== "object") return null;

		const before = applied.rev;
		const result = apply(got.values, got.rev);
		save(result.values, got.rev);
		if (before !== got.rev) {
			broker.logger.info("Settings from the AppServer applied", { rev: got.rev, keys: Object.keys(result.values), restartRequired: result.restartRequired, rejected: Object.keys(result.rejected) });
			try { EVENTLOG.record("worker.config", { subject: "settings", message: `${Object.keys(result.values).length} settings applied`, rev: got.rev }); } catch (e) { /* no event log in a test */ }
		}
		return result;
	} catch (e) {
		broker.logger.warn("Settings could not be fetched from the AppServer", e && e.message);
		return null;
	}
}

// What a heartbeat reports
const state = () => ({ rev: applied.rev, appliedAt: applied.appliedAt, restartRequired: applied.restartRequired, rejected: applied.rejected });

// Whether the AppServer wants another revision than this worker runs
const isStale = rev => enabled() && !!rev && rev !== applied.rev;

module.exports = { loadCached, apply, sync, state, isStale, enabled };
