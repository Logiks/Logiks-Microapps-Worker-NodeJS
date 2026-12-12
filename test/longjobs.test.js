const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longjobs-"));
global.LOGIKS_CONFIG = { ROOT_PATH: process.cwd() };
process.env.LONGJOBS_DIR = dir;
process.env.INSTANCE_DIR = path.join(dir, "instances");
process.env.NODE_ID = "test";
process.env.LONGJOBS_BACKOFF_MS = "20";
process.env.LONGJOBS_CONCURRENCY = "2";
const LONGJOBS = require("../helpers/longjobs.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(10); }
    throw new Error("waitFor timed out");
}
const status = id => LONGJOBS.get(id).status;
const finished = id => waitFor(() => ["completed", "failed", "cancelled"].includes(status(id)) && LONGJOBS.get(id));

LONGJOBS.resume();
after(() => { LONGJOBS.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });

test("runs a job with ctx.each and reports progress and result", async () => {
    const seen = [];
    LONGJOBS.events.on("completed", j => seen.push(j.id));
    LONGJOBS.register("sum", async ctx => {
        let sum = 0;
        await ctx.each(Array.from({ length: 250 }, (_, i) => i), i => { sum += i; }, { batchSize: 100 });
        return { sum };
    });
    const { id } = await LONGJOBS.start("sum");
    const job = await finished(id);
    assert.equal(job.status, "completed");
    assert.deepEqual(job.result, { sum: 31125 });
    assert.equal(job.progress.percent, 100);
    assert.ok(seen.includes(id), "completed event");
});

test("retries a failing attempt, and does not retry retryable=false", async () => {
    let n = 0;
    LONGJOBS.register("flaky", async () => { if (++n < 2) throw new Error("boom"); });
    const a = await finished((await LONGJOBS.start("flaky")).id);
    assert.equal(a.status, "completed");
    assert.equal(a.attempts, 2);

    const failed = [];
    LONGJOBS.events.on("failed", j => failed.push(j.id));
    LONGJOBS.register("fatal", async () => { throw Object.assign(new Error("no"), { retryable: false }); });
    const b = await finished((await LONGJOBS.start("fatal")).id);
    assert.equal(b.status, "failed");
    assert.equal(b.attempts, 1);
    assert.ok(failed.includes(b.id), "failed event");
});

test("cancel ends the job even if the handler throws afterwards", async () => {
    LONGJOBS.register("late-throw", async () => { await sleep(150); throw new Error("died after cancel"); });
    const { id } = await LONGJOBS.start("late-throw");
    await waitFor(() => status(id) === "running");
    assert.ok(LONGJOBS.cancel(id));
    assert.equal((await finished(id)).status, "cancelled");
});

test("an item with retryable=false fails the whole job", async () => {
    LONGJOBS.register("each-fatal", async ctx => {
        await ctx.each([1, 2, 3], () => { throw Object.assign(new Error("fatal item"), { retryable: false }); });
    });
    assert.equal((await finished((await LONGJOBS.start("each-fatal")).id)).status, "failed");
});

test("pause keeps the checkpoint and failures of a half done batch are not counted twice", async () => {
    let jobId, paused = false;
    LONGJOBS.register("pausable", async ctx => {
        await ctx.each(Array.from({ length: 30 }, (_, i) => i), async i => {
            if (i === 12 || i === 22) throw new Error("bad item " + i);        //counted once each
            if (i === 25 && !paused) { paused = true; LONGJOBS.pause(jobId); }
            await sleep(1);
        }, { batchSize: 10 });
    });
    const job = await LONGJOBS.start("pausable");
    jobId = job.id;
    await waitFor(() => status(jobId) === "paused");
    assert.equal(LONGJOBS.get(jobId).state.each.default.cursor, 20, "stopped at the checkpoint");
    assert.equal(LONGJOBS.get(jobId).attempts, 0, "a pause is not an attempt");
    assert.ok(LONGJOBS.unpause(jobId));

    const done = await finished(jobId);
    assert.equal(done.status, "completed");
    assert.equal(done.failures.count, 2);
});

test("a list that changed order between attempts fails instead of skipping items", async () => {
    let attempt = 0;
    LONGJOBS.register("reordered", async ctx => {
        attempt++;
        const list = attempt === 1 ? [1, 2, 3, 4, 5, 6] : [6, 5, 4, 3, 2, 1];
        await ctx.each(list, i => { if (attempt === 1 && i === 4) throw new Error("first attempt dies"); },
            { batchSize: 2, continueOnError: false });
    });
    const job = await finished((await LONGJOBS.start("reordered")).id);
    assert.equal(job.status, "failed");
    assert.match(job.error.message, /not the same as before/);
});

test("onChange restart starts the loop over", async () => {
    let attempt = 0;
    const ran = [];
    LONGJOBS.register("restart-on-change", async ctx => {
        attempt++;
        const list = attempt === 1 ? [1, 2, 3, 4] : [9, 8];
        await ctx.each(list, i => { if (attempt === 1 && i === 3) throw new Error("die"); if (attempt === 2) ran.push(i); },
            { batchSize: 2, continueOnError: false, onChange: "restart" });
    });
    assert.equal((await finished((await LONGJOBS.start("restart-on-change")).id)).status, "completed");
    assert.deepEqual(ran, [9, 8]);
});

test("timeoutMs fails an attempt even when the handler ignores the abort", async () => {
    LONGJOBS.register("hang", async () => { await sleep(1500); });
    const t0 = Date.now();
    const job = await finished((await LONGJOBS.start("hang", {}, { timeoutMs: 100, maxAttempts: 1 })).id);
    assert.equal(job.status, "failed");
    assert.match(job.error.message, /Timed out after 100ms/);
    assert.ok(Date.now() - t0 < 1000, "did not wait for the handler");
});

test("stallMs fails a silent job but not one that keeps working", async () => {
    LONGJOBS.register("silent", async () => { await sleep(1500); });
    const a = await finished((await LONGJOBS.start("silent", {}, { stallMs: 150, maxAttempts: 1 })).id);
    assert.equal(a.status, "failed");
    assert.match(a.error.message, /No sign of life/);

    LONGJOBS.register("busy", async ctx => { await ctx.each(Array.from({ length: 20 }, (_, i) => i), () => sleep(30), { batchSize: 5 }); });
    const b = await finished((await LONGJOBS.start("busy", {}, { stallMs: 200, maxAttempts: 1 })).id);
    assert.equal(b.status, "completed");
});

test("higher priority waits less, equal priority keeps its order", async () => {
    const order = [];
    let release;
    const gate = new Promise(r => release = r);
    LONGJOBS.register("gate", async () => { await gate; });
    LONGJOBS.register("mark", async ctx => { order.push(ctx.params.name); });

    //both slots busy, so these three queue up
    const g1 = await LONGJOBS.start("gate"), g2 = await LONGJOBS.start("gate");
    await waitFor(() => status(g1.id) === "running" && status(g2.id) === "running");
    const low = await LONGJOBS.start("mark", { name: "low" });
    const high = await LONGJOBS.start("mark", { name: "high" }, { priority: 5 });
    const low2 = await LONGJOBS.start("mark", { name: "low2" });
    release();
    await Promise.all([low, high, low2].map(j => finished(j.id)));
    assert.deepEqual(order, ["high", "low", "low2"]);
});

test("key returns the running job instead of starting a second one", async () => {
    let release;
    const gate = new Promise(r => release = r);
    LONGJOBS.register("keyed", async () => { await gate; });
    const a = await LONGJOBS.start("keyed", {}, { key: "same" });
    const b = await LONGJOBS.start("keyed", {}, { key: "same" });
    assert.equal(a.id, b.id);
    release();
    await finished(a.id);
});

test("a queued job can be paused and a paused job cancelled", async () => {
    let release;
    const gate = new Promise(r => release = r);
    LONGJOBS.register("hold", async () => { await gate; });
    const a = await LONGJOBS.start("hold"), b = await LONGJOBS.start("hold");
    await waitFor(() => status(a.id) === "running" && status(b.id) === "running");
    const queued = await LONGJOBS.start("hold");
    assert.ok(LONGJOBS.pause(queued.id));
    assert.equal(status(queued.id), "paused");
    assert.ok(LONGJOBS.cancel(queued.id));
    assert.equal(status(queued.id), "cancelled");
    release();
    await finished(a.id); await finished(b.id);
});

test("health shows a recent failed job", async () => {
    LONGJOBS.register("health-fail", async () => { throw Object.assign(new Error("health boom"), { retryable: false }); });
    const { id } = await LONGJOBS.start("health-fail");
    await finished(id);
    const h = LONGJOBS.health();
    assert.equal(h.ok, false);
    assert.ok(h.failedRecent.some(f => f.id === id && f.error === "health boom"));
});

test("types lists what the AppServer may start", () => {
    LONGJOBS.register("open", async () => {}, { remote: true });
    const t = Object.fromEntries(LONGJOBS.types().map(x => [x.type, x.remote]));
    assert.equal(t.open, true);
    assert.equal(t.sum, false);
});

test("a job interrupted by a crash continues from its checkpoint after the restart", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "longjobs-crash-"));
    const child = path.join(__dirname, "fixtures", "longjobs_child.js");
    const crash = spawnSync(process.execPath, [child, "crash", d]);
    assert.equal(crash.status, 1, "worker died");
    const out = spawnSync(process.execPath, [child, "check", d]).stdout.toString().trim().split("\n").pop();
    const job = JSON.parse(out);
    assert.equal(job.status, "completed");
    assert.equal(job.progress.done, 2000);
    assert.equal(job.resumed, 1);
    fs.rmSync(d, { recursive: true, force: true });
});

test("a job that keeps killing the worker is given up after maxAttempts", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "longjobs-loop-"));
    const child = path.join(__dirname, "fixtures", "longjobs_child.js");
    spawnSync(process.execPath, [child, "crash", d, "2"]);
    spawnSync(process.execPath, [child, "crash", d, "2"]);        //the restart that resumes it dies again
    const job = JSON.parse(spawnSync(process.execPath, [child, "check", d]).stdout.toString().trim().split("\n").pop());
    assert.equal(job.status, "failed");
    assert.match(job.error, /went down during each of 2 attempts/);
    fs.rmSync(d, { recursive: true, force: true });
});

test("SIGTERM stops a running job cleanly, the next start continues it without using an attempt", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "longjobs-term-"));
    const child = path.join(__dirname, "fixtures", "longjobs_child.js");
    const { spawn } = require("child_process");

    const p = spawn(process.execPath, [child, "slow", d]);
    await sleep(500);
    p.kill("SIGTERM");
    await new Promise(r => p.on("exit", r));

    const saved = JSON.parse(fs.readFileSync(path.join(d, fs.readdirSync(d).find(f => f.endsWith(".json")))));
    assert.equal(saved.status, "running", "left as running for the next start");
    assert.equal(saved.attempts, 0, "the stop was not an attempt");
    assert.ok(saved.state.each.default.cursor > 0, "checkpoint was kept");

    const job = JSON.parse(spawnSync(process.execPath, [child, "check", d]).stdout.toString().trim().split("\n").pop());
    assert.equal(job.status, "completed");
    assert.equal(job.resumed, 1);
    fs.rmSync(d, { recursive: true, force: true });
});
