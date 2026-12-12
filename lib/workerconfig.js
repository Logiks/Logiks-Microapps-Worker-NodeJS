// Which settings of a worker the AppServer may set, and how they are checked and combined.
// The same file is in the worker (lib/workerconfig.js): the AppServer refuses a bad value when it is saved,
// the worker refuses it again when it is received. Keep both copies identical.
//
// Only settings listed here can be set from outside. Folders, Redis URLs and secrets stay with the worker's own .env.

"use strict";

const bool = { type: "boolean" };
const int = (min, max) => ({ type: "integer", min, max });

// restart: true = the worker reads it once when it starts, so a change is used from the next start
const KEYS = {
	ENABLE_FILE_EDIT:              { ...bool, group: "plugins", desc: "Allow changing plugin and worker files" },
	ENABLE_PLUGIN_INSTALL:         { ...bool, group: "plugins", desc: "Allow installing plugins from a repo, zip or URL, and updating them from git (needs ENABLE_FILE_EDIT)" },
	ENABLE_PLUGINS_INSTALL_DEPS:   { ...bool, group: "plugins", desc: "Install the npm requirements of a plugin (logiks.json dependencies)" },
	ENABLE_DBMIGRATION:            { ...bool, group: "plugins", desc: "Apply the database changes of a plugin when it is installed or the worker starts" },
	PLUGIN_INSTALL_HOSTS:          { type: "hostlist", group: "plugins", desc: "Hosts packages may come from, comma separated. Empty means any public host" },
	PLUGIN_INSTALL_ALLOW_SSH:      { ...bool, group: "plugins", desc: "Allow ssh:// git URLs" },
	PLUGIN_INSTALL_ALLOW_PRIVATE:  { ...bool, group: "plugins", desc: "Allow packages from hosts on a private network" },
	PLUGINS_WATCH:                 { ...bool, group: "plugins", restart: true, desc: "Development only: reload a plugin when its server files are saved" },
	ENABLE_APP_UPDATE:             { ...bool, group: "update", desc: "Update this worker's own code from its git repository (needs PM2, Docker or Kubernetes to start it again)" },
	LONGJOBS_CONCURRENCY:          { ...int(1, 64), group: "jobs", restart: true, desc: "Long jobs running at the same time" },
	LONGJOBS_KEEP_DAYS:            { ...int(0, 3650), group: "jobs", restart: true, desc: "Days finished jobs are kept" },
	LONGJOBS_TIMEOUT_MIN:          { ...int(0, 100000), group: "jobs", restart: true, desc: "Minutes after which a job is stopped, 0 for never" },
	LONGJOBS_HEALTH_WINDOW_MIN:    { ...int(1, 100000), group: "jobs", restart: true, desc: "Failures this recent make the health check degraded" },
	LONGJOBS_STALL_MIN:            { ...int(1, 100000), group: "jobs", restart: true, desc: "A running job silent for this long is reported" },
	EVENTLOG_MAX:                  { ...int(10, 100000), group: "events", restart: true, desc: "Events kept in the saved list" }
};

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;

// The value in the form it is stored and sent, or throws an Error saying what is wrong with it
function check(key, value) {
	const spec = Object.prototype.hasOwnProperty.call(KEYS, key) ? KEYS[key] : null;
	if (!spec) throw new Error(`${key} cannot be set from the AppServer`);

	switch (spec.type) {
		case "boolean":
			if (value === true || value === "true") return true;
			if (value === false || value === "false") return false;
			throw new Error(`${key} must be true or false`);
		case "integer": {
			const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
			if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw new Error(`${key} must be a whole number from ${spec.min} to ${spec.max}`);
			return n;
		}
		case "hostlist": {
			if (typeof value !== "string" || value.length > 2000) throw new Error(`${key} must be a list of hosts, comma separated`);
			const hosts = value.split(",").map(h => h.trim().toLowerCase()).filter(Boolean);
			const bad = hosts.find(h => !HOST.test(h));
			if (bad) throw new Error(`${key} has an invalid host: ${bad.substring(0, 60)}`);
			return hosts.join(",");
		}
		default:
			throw new Error(`${key} has an unknown type`);
	}
}

// { accepted, rejected: { key: reason } }. A bad entry does not stop the others
function sanitize(config) {
	const accepted = {}, rejected = {};
	for (const [key, value] of Object.entries(config && typeof config === "object" ? config : {})) {
		try { accepted[key] = check(key, value); } catch (e) { rejected[key] = e.message; }
	}
	return { accepted, rejected };
}

// What a worker runs with: the global settings, then those of its own node over them.
// Returns { values, source: { key: "global" | "node" } }
function effective(globalConfig, nodeConfig) {
	const values = {}, source = {};
	for (const [scope, config] of [["global", globalConfig], ["node", nodeConfig]]) {
		for (const [key, value] of Object.entries(sanitize(config).accepted)) { values[key] = value; source[key] = scope; }
	}
	return { values, source };
}

// Short fingerprint of a set of values, the same on both sides
function revision(values) {
	const sorted = Object.keys(values || {}).sort().map(k => [k, values[k]]);
	return require("crypto").createHash("sha1").update(JSON.stringify(sorted)).digest("hex").substring(0, 12);
}

// Environment variables take strings
const toEnv = value => String(value);

module.exports = { KEYS, check, sanitize, effective, revision, toEnv };
