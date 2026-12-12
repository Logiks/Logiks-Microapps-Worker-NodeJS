const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-"));
global.LOGIKS_CONFIG = { ROOT_PATH: process.cwd(), tasks: [{ name: "from-config", handler: "noop", every: "1h" }] };
global.PLUGINS = {                                   //a plugin with its own tasks in its logiks.json
    listPluginFolders: () => ["crm"],
    getConfig: () => ({ tasks: [{ name: "sync", handler: "noop", cron: "0 * * * *" }] })
};
process.env.TASKS_DIR = dir;
process.env.INSTANCE_DIR = path.join(dir, "instances");
process.env.NODE_ID = "test";
process.env.TASKS_BACKOFF_MS = "20";
const TASKS = require("../helpers/tasks.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(10); }
    throw new Error("waitFor timed out");
}
const lastRun = name => TASKS.get(name).lastRun;
const done = (name, runs = 1) => waitFor(() => TASKS.get(name).runs >= runs && !TASKS.get(name).isRunning && TASKS.get(name));

TASKS.register("noop", async () => {});
TASKS.resume();
after(() => { TASKS.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });

// ------------------------------------------------------------ when

test("cron: steps, weekdays, day-of-month OR weekday, leap day, bad input", () => {
    const from = new Date(2026, 11, 11, 10, 7).getTime();            //local time, like the default schedule
    const at = w => new Date(TASKS.nextRun(w, from));
    assert.deepEqual([at({ cron: "*/15 * * * *" }).getHours(), at({ cron: "*/15 * * * *" }).getMinutes()], [10, 15]);
    assert.equal(at({ cron: "0 6 * * 1" }).getDay(), 1);
    assert.equal(at({ cron: "0 0 13 * 5" }).getDate(), 12 + 1);                   //Sat 12th is not matched, Sun 13th is
    assert.equal(at({ cron: "30 2 29 2 *" }).getFullYear(), 2028);
    assert.throws(() => TASKS.nextRun({ cron: "61 * * * *" }), /out of range/);
    assert.throws(() => TASKS.nextRun({ cron: "* * * *" }), /5 fields/);
});

test("cron in a time zone, over daylight saving changes", () => {
    const ny = "America/New_York", iso = (w, from) => new Date(TASKS.nextRun(w, from)).toISOString();
    //02:30 does not exist on 8 March 2026, it runs right after the gap, the next day it is back to 02:30
    assert.equal(iso({ cron: "30 2 * * *", tz: ny }, Date.UTC(2026, 2, 8, 5, 0)), "2026-03-08T07:30:00.000Z");
    assert.equal(iso({ cron: "30 2 * * *", tz: ny }, Date.UTC(2026, 2, 8, 8, 0)), "2026-03-09T06:30:00.000Z");
    //01:30 happens twice on 1 November, it runs once
    assert.equal(iso({ cron: "30 1 * * *", tz: ny }, Date.UTC(2026, 10, 1, 3, 0)), "2026-11-01T05:30:00.000Z");
    assert.equal(iso({ cron: "30 1 * * *", tz: ny }, Date.UTC(2026, 10, 1, 5, 30)), "2026-11-02T06:30:00.000Z");
    assert.equal(iso({ cron: "0 6 * * *", tz: "Asia/Kolkata" }, Date.UTC(2026, 11, 11, 0, 0)), "2026-12-11T00:30:00.000Z");
    assert.throws(() => TASKS.nextRun({ cron: "0 6 * * *", tz: "Mars/Base" }), /Unknown time zone/);
});

// ------------------------------------------------------------ running

test("runs a task, records it, and keeps the options given to register()", async () => {
    let n = 0;
    TASKS.register("flaky", async ctx => { n++; if (ctx.attempt < 2) throw new Error("boom"); }, { maxAttempts: 2 });
    TASKS.schedule({ name: "t-flaky", handler: "flaky", every: "1h" });
    assert.equal(TASKS.get("t-flaky").maxAttempts, 2, "default from register()");
    TASKS.runNow("t-flaky");
    await done("t-flaky");
    assert.equal(lastRun("t-flaky").status, "ok");
    assert.equal(lastRun("t-flaky").attempts, 2);
    assert.equal(n, 2);
});

test("does not retry retryable=false, and tells the failed event", async () => {
    const failed = [];
    TASKS.events.on("failed", i => failed.push(i.task));
    let n = 0;
    TASKS.register("fatal", async () => { n++; throw Object.assign(new Error("no"), { retryable: false }); });
    TASKS.schedule({ name: "t-fatal", handler: "fatal", every: "1h" });
    TASKS.runNow("t-fatal");
    await done("t-fatal");
    assert.equal(n, 1);
    assert.equal(lastRun("t-fatal").status, "failed");
    assert.ok(failed.includes("t-fatal"));
});

test("a timed out attempt is aborted before the next one starts", async () => {
    const signals = [];
    TASKS.register("slowfirst", async ctx => {
        signals.push(ctx.signal);
        if (ctx.attempt === 1) await new Promise(() => {});      //never ends, only the timeout stops it
    });
    TASKS.schedule({ name: "t-timeout", handler: "slowfirst", every: "1h", timeoutMs: 80, maxAttempts: 2 });
    TASKS.runNow("t-timeout");
    await done("t-timeout");
    assert.equal(lastRun("t-timeout").status, "ok");
    assert.equal(signals[0].aborted, true, "first attempt told to stop");
    assert.equal(signals[1].aborted, false, "second attempt has a fresh signal");
});

test("removing a task while it waits to retry stops it, and the name can be used again", async () => {
    let calls = 0;
    TASKS.register("always-fails", async () => { calls++; throw new Error("x"); }, { maxAttempts: 3 });
    process.env.TASKS_BACKOFF_MS = "20";
    TASKS.schedule({ name: "t-removed", handler: "always-fails", every: "1h" });
    TASKS.runNow("t-removed");
    await waitFor(() => calls === 1);
    TASKS.unschedule("t-removed");
    await sleep(150);
    assert.equal(calls, 1, "no further attempt");

    TASKS.schedule({ name: "t-removed", handler: "noop", every: "1h" });
    TASKS.runNow("t-removed");                                  //would throw 'already running' if the old mark was left
    await done("t-removed");
    assert.equal(lastRun("t-removed").status, "ok");
});

test("a run that is still going makes the next planned run be skipped", async () => {
    TASKS.register("two-seconds", async () => { await sleep(2300); });
    TASKS.schedule({ name: "t-overlap", handler: "two-seconds", every: "1s", timeoutMs: 0 });
    await waitFor(() => TASKS.get("t-overlap").history.some(h => h.status === "skipped"), 4000);
    TASKS.unschedule("t-overlap");
});

test("changing a task while it runs keeps one record of the run", async () => {
    TASKS.register("quick-slow", async () => { await sleep(150); });
    TASKS.schedule({ name: "t-update", handler: "quick-slow", every: "1h", params: { v: 1 } });
    TASKS.runNow("t-update");
    await waitFor(() => TASKS.get("t-update").isRunning);
    TASKS.schedule({ name: "t-update", handler: "quick-slow", every: "1h", params: { v: 2 } });
    assert.equal(TASKS.get("t-update").params.v, 2);
    await done("t-update");
    assert.equal(TASKS.get("t-update").runs, 1);
    assert.equal(TASKS.get("t-update").history.length, 1);
});

test("pauseAfter disables a task that keeps failing, enable brings it back", async () => {
    const paused = [];
    TASKS.events.on("paused", i => paused.push(i.task));
    TASKS.register("bad", async () => { throw Object.assign(new Error("bad"), { retryable: false }); });
    TASKS.schedule({ name: "t-pause", handler: "bad", every: "1h", pauseAfter: 2 });
    TASKS.runNow("t-pause"); await done("t-pause", 1);
    assert.equal(TASKS.get("t-pause").enabled, true);
    TASKS.runNow("t-pause"); await done("t-pause", 2);

    const t = TASKS.get("t-pause");
    assert.equal(t.enabled, false);
    assert.equal(t.pausedBy, "failures");
    assert.ok(paused.includes("t-pause"));
    assert.ok(TASKS.health().paused.some(p => p.name === "t-pause"));

    TASKS.enable("t-pause");
    assert.equal(TASKS.get("t-pause").enabled, true);
    assert.equal(TASKS.get("t-pause").consecutiveFailures, 0);
});

// ------------------------------------------------------------ one worker only

test("singleton: only the worker that gets the lock runs the task", async () => {
    let calls = 0, grant = false;
    const keys = [];
    TASKS.useLockClient({ set: async (key, val, px, ttl, nx) => { keys.push([key, ttl]); return grant ? "OK" : null; } });
    TASKS.register("once-only", async () => { calls++; });
    TASKS.schedule({ name: "t-single", handler: "once-only", every: "1s", singleton: true });

    await waitFor(() => TASKS.get("t-single").history.some(h => h.status === "skipped" && /another worker/.test(h.error)), 3000);
    assert.equal(calls, 0, "lost the lock, did not run");
    assert.ok(keys[0][0].endsWith(":t-single:every"));
    assert.equal(keys[0][1], 1000, "a 1s interval gets the 1s minimum, longer ones 80% of the interval");

    grant = true;
    await waitFor(() => calls > 0, 3000);
    TASKS.unschedule("t-single");
});

test("singleton: runs anyway when the lock cannot be checked", async () => {
    let calls = 0;
    TASKS.useLockClient({ set: async () => { throw new Error("redis down"); } });
    TASKS.register("still-runs", async () => { calls++; });
    TASKS.schedule({ name: "t-redis-down", handler: "still-runs", every: "1s", singleton: true });
    await waitFor(() => calls > 0, 3000);
    TASKS.unschedule("t-redis-down");
});

// ------------------------------------------------------------ logiks.json, plugins, health, remote

test("tasks of logiks.json and of plugins are loaded", () => {
    const names = TASKS.list().map(t => t.name);
    assert.ok(names.includes("from-config"));
    assert.ok(names.includes("crm:sync"));
    assert.equal(TASKS.get("crm:sync").source, "plugin:crm");
});

test("health reports a task without a handler and a failing one", async () => {
    TASKS.schedule({ name: "t-nohandler", handler: "does.not.exist", every: "1h" });
    const h = TASKS.health();
    assert.equal(h.ok, false);
    assert.ok(h.missingHandlers.some(m => m.name === "t-nohandler"));
    TASKS.unschedule("t-nohandler");

    TASKS.register("bad2", async () => { throw Object.assign(new Error("health boom"), { retryable: false }); });
    TASKS.schedule({ name: "t-failing", handler: "bad2", every: "1h" });
    TASKS.runNow("t-failing");
    await done("t-failing");
    assert.ok(TASKS.health().failing.some(f => f.name === "t-failing" && f.error === "health boom"));
    TASKS.unschedule("t-failing");
});

test("a task can start a long job, keyed by its name", async () => {
    const started = [];
    global.LONGJOBS = { start: async (type, params, opts) => { started.push([type, params, opts]); return {}; } };
    TASKS.schedule({ name: "t-longjob", longjob: "big.export", every: "1h", params: { year: 2026 } });
    TASKS.runNow("t-longjob");
    await done("t-longjob");
    assert.deepEqual(started, [["big.export", { year: 2026 }, { key: "t-longjob", title: "t-longjob" }]]);
    delete global.LONGJOBS;
});

test("handlers lists what the AppServer may schedule", () => {
    TASKS.register("open", async () => {}, { remote: true });
    const h = Object.fromEntries(TASKS.handlers().map(x => [x.name, x.remote]));
    assert.equal(h.open, true);
    assert.equal(h.noop, false);
});

// ------------------------------------------------------------ restarts

test("after a crash mid-run: catchup once runs it again, skip waits; logiks.json changes are applied", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-crash-"));
    const child = path.join(__dirname, "fixtures", "tasks_child.js");
    assert.equal(spawnSync(process.execPath, [child, "setup", d]).status, 1, "worker died");

    const out = spawnSync(process.execPath, [child, "check", d]).stdout.toString().trim().split("\n").pop();
    const r = JSON.parse(out);
    assert.deepEqual(r.names, ["a", "once", "skip"], "task b was removed from logiks.json");
    assert.deepEqual(r.onceHistory, ["interrupted"]);
    assert.deepEqual(r.skipHistory, ["interrupted"]);
    assert.equal(r.onceRunsAgain, true);
    assert.equal(r.skipWaits, true);
    fs.rmSync(d, { recursive: true, force: true });
});

test("an unreadable tasks file is kept aside, not overwritten", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-bad-"));
    fs.writeFileSync(path.join(d, "child.json"), "{bad");
    spawnSync(process.execPath, [path.join(__dirname, "fixtures", "tasks_child.js"), "check", d]);
    assert.ok(fs.readdirSync(d).some(f => f.startsWith("child.json.corrupt-")));
    fs.rmSync(d, { recursive: true, force: true });
});

// ------------------------------------------------------------ the lock through the real redis client

test("singleton with the real redis client: a key held by another worker skips the run, and it runs once the key is gone", async () => {
    const startFakeRedis = require("./fixtures/fake_redis.js");
    const Redis = require("ioredis");
    const redis = await startFakeRedis();
    process.env.TASKS_LOCK_REDIS = redis.url;
    TASKS.useLockClient(undefined);                      //forget the fake client of the earlier test, look at the environment again

    let calls = 0;
    TASKS.register("real-lock", async () => { calls++; });

    //another worker already holds the key of this task
    const other = new Redis(redis.url, { maxRetriesPerRequest: 1 });
    await other.set("logiks:tasks:default:t-real-lock:every", "other-worker", "PX", 1600, "NX");

    TASKS.schedule({ name: "t-real-lock", handler: "real-lock", every: "1s", singleton: true });
    await waitFor(() => TASKS.get("t-real-lock").history.some(h => h.status === "skipped" && /another worker/.test(h.error)), 3000);
    assert.equal(calls, 0);

    await waitFor(() => calls > 0, 4000);                    //the other key ran out, now this worker gets it
    assert.ok(redis.keys().some(k => k.endsWith(":t-real-lock:every")));

    TASKS.unschedule("t-real-lock");
    other.disconnect();
    TASKS.useLockClient(null);
    redis.close();
});
