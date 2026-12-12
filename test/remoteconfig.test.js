"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
process.env.WORKER_ROOT = root;
process.env.ENABLE_PLUGIN_INSTALL = "false";
delete process.env.LONGJOBS_CONCURRENCY;
const RC = require("../lib/remoteconfig");
const WC = require("../lib/workerconfig");

const logger = { info() {}, warn() {} };
const brokerWith = (answer, fail) => ({ nodeID: "worker-x", logger, call: async () => { if (fail) throw new Error("down"); return answer; } });

test("only listed settings with a valid value are accepted", () => {
	const { accepted, rejected } = WC.sanitize({ ENABLE_PLUGIN_INSTALL: "true", LONGJOBS_CONCURRENCY: 0, TASKS_DIR: "/etc", PATH: "x", PLUGIN_INSTALL_HOSTS: "github.com, *.gitlab.com", ENABLE_DBMIGRATION: "yes" });
	assert.deepStrictEqual(accepted, { ENABLE_PLUGIN_INSTALL: true, PLUGIN_INSTALL_HOSTS: "github.com,*.gitlab.com" });
	assert.deepStrictEqual(Object.keys(rejected).sort(), ["ENABLE_DBMIGRATION", "LONGJOBS_CONCURRENCY", "PATH", "TASKS_DIR"]);
	assert.throws(() => WC.check("__proto__", 1));
	assert.throws(() => WC.check("PLUGIN_INSTALL_HOSTS", "a b;rm"));
});

test("the node's settings win over the global ones", () => {
	const { values, source } = WC.effective({ ENABLE_FILE_EDIT: true, EVENTLOG_MAX: 500 }, { ENABLE_FILE_EDIT: false });
	assert.deepStrictEqual(values, { ENABLE_FILE_EDIT: false, EVENTLOG_MAX: 500 });
	assert.deepStrictEqual(source, { ENABLE_FILE_EDIT: "node", EVENTLOG_MAX: "global" });
	assert.strictEqual(WC.revision({ a: 1, b: 2 }), WC.revision({ b: 2, a: 1 }));
});

test("sync applies, saves, reports restart keys and goes back to .env when a setting is removed", async () => {
	RC.loadCached();
	assert.strictEqual(RC.isStale("abc"), true);

	let r = await RC.sync(brokerWith({ rev: "r1", values: { ENABLE_PLUGIN_INSTALL: true, LONGJOBS_CONCURRENCY: 5, NODE_OPTIONS: "--evil" } }));
	assert.strictEqual(process.env.ENABLE_PLUGIN_INSTALL, "true");
	assert.strictEqual(process.env.NODE_OPTIONS, undefined);
	assert.deepStrictEqual(r.restartRequired, ["LONGJOBS_CONCURRENCY"]);
	assert.ok(r.rejected.NODE_OPTIONS);
	assert.strictEqual(RC.isStale("r1"), false);
	assert.ok(fs.existsSync(path.join(root, "data", "config", "remote.json")));

	r = await RC.sync(brokerWith({ rev: "r2", values: {} }));
	assert.strictEqual(process.env.ENABLE_PLUGIN_INSTALL, "false");
	assert.strictEqual(process.env.LONGJOBS_CONCURRENCY, undefined);
	assert.deepStrictEqual(r.restartRequired, []);
});

test("an AppServer which cannot be reached leaves the settings as they are", async () => {
	await RC.sync(brokerWith({ rev: "r3", values: { ENABLE_FILE_EDIT: true } }));
	assert.strictEqual(await RC.sync(brokerWith(null, true)), null);
	assert.strictEqual(process.env.ENABLE_FILE_EDIT, "true");
});

test("the next start uses the saved settings, and WORKER_REMOTE_CONFIG=false ignores them", () => {
	const { execFileSync } = require("child_process");
	const code = `process.env.WORKER_ROOT=${JSON.stringify(root)};require(${JSON.stringify(path.resolve(__dirname, "../lib/remoteconfig"))}).loadCached();console.log(process.env.ENABLE_FILE_EDIT)`;
	const run = env => execFileSync(process.execPath, ["-e", code], { env: { PATH: process.env.PATH, ...env } }).toString().trim();
	assert.strictEqual(run({}), "true");
	assert.strictEqual(run({ WORKER_REMOTE_CONFIG: "false" }), "undefined");
});
