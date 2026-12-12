const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eventlog-"));
global.LOGIKS_CONFIG = { ROOT_PATH: process.cwd() };
process.env.EVENTLOG_DIR = dir;
process.env.INSTANCE_DIR = path.join(dir, "instances");
process.env.NODE_ID = "test";
process.env.EVENTLOG_MAX = "5";
const EVENTLOG = require("../helpers/eventlog.js");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("lists newest first and filters by type, level and id", () => {
    EVENTLOG.record("jobs.completed", { subject: "a" });
    EVENTLOG.record("jobs.failed", { subject: "b", message: "boom" }, "error");
    EVENTLOG.record("tasks.paused", { subject: "c" }, "warn");

    const all = EVENTLOG.list().events;
    assert.deepEqual(all.map(e => e.subject), ["c", "b", "a"]);
    assert.deepEqual(EVENTLOG.list({ type: "jobs" }).events.map(e => e.subject), ["b", "a"], "prefix match");
    assert.equal(EVENTLOG.list({ type: "job" }).events.length, 0, "not a plain text search");
    assert.deepEqual(EVENTLOG.list({ level: "error" }).events.map(e => e.message), ["boom"]);
    const firstId = all[2].id;
    assert.deepEqual(EVENTLOG.list({ afterId: firstId }).events.map(e => e.subject), ["c", "b"]);
    assert.equal(EVENTLOG.list({ limit: 1 }).events.length, 1);
    assert.equal(EVENTLOG.list().lastId, all[0].id);
});

test("keeps only the last EVENTLOG_MAX events, ids keep growing", () => {
    for (let i = 0; i < 10; i++) EVENTLOG.record("jobs.completed", { subject: "n" + i });
    const r = EVENTLOG.list();
    assert.equal(r.total, 5);
    assert.deepEqual(r.events.map(e => e.subject), ["n9", "n8", "n7", "n6", "n5"]);
    assert.ok(r.lastId >= 13);
});

test("survives a restart and carries on numbering", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "eventlog-restart-"));
    const code = `global.LOGIKS_CONFIG={ROOT_PATH:process.cwd()};process.env.NODE_ID="r";process.env.EVENTLOG_DIR=${JSON.stringify(d)};process.env.INSTANCE_DIR=${JSON.stringify(d + "/instances")};
        const E=require("./helpers/eventlog.js");
        E.record("worker.started",{subject:"run"}); const r=E.list(); console.log(JSON.stringify({total:r.total,lastId:r.lastId}));
        process.exit(0);`;                                           //exits like the worker does, the save must still happen
    const run = () => JSON.parse(spawnSync(process.execPath, ["-e", code]).stdout.toString().trim());
    assert.deepEqual(run(), { total: 1, lastId: 1 });
    assert.deepEqual(run(), { total: 2, lastId: 2 });
    fs.rmSync(d, { recursive: true, force: true });
});

test("an unreadable file is kept aside and the log starts empty", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "eventlog-bad-"));
    fs.writeFileSync(path.join(d, "r.json"), "{bad");
    const code = `global.LOGIKS_CONFIG={ROOT_PATH:process.cwd()};process.env.NODE_ID="r";process.env.EVENTLOG_DIR=${JSON.stringify(d)};process.env.INSTANCE_DIR=${JSON.stringify(d + "/instances")};
        console.log(require("./helpers/eventlog.js").list().total)`;
    assert.equal(spawnSync(process.execPath, ["-e", code]).stdout.toString().trim(), "0");
    assert.ok(fs.readdirSync(d).some(f => f.startsWith("r.json.corrupt-")));
    fs.rmSync(d, { recursive: true, force: true });
});

test("worker.events.list passes the filters on", () => {
    global.EVENTLOG = EVENTLOG;
    global.COMMONS = { assertAppServer() {} };
    const svc = require("../services/worker/events.service.js");
    const r = svc.actions.list.handler({ params: { level: "warn" } });
    assert.ok(r.events.every(e => e.level === "warn"));
    assert.ok("lastId" in r && "total" in r);
});
