//Several workers with one NODE_ID and one data folder (pm2 cluster, or a zero downtime reload): each gets its own id,
//and the work of one that stopped is taken over by one that runs. Real processes, they are what the lock is about.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instance-"));
const start = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, "fixtures", "instance_child.js"), dir], { stdio: ["pipe", "pipe", "inherit"] });
    let buf = "", waiting = [];
    p.stdout.on("data", d => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            if (line.startsWith("{")) { const w = waiting.shift(); w && w(JSON.parse(line)); }
        }
    });
    p.once("error", reject);
    p.ask = cmd => new Promise(r => { waiting.push(r); if (cmd) p.stdin.write(cmd + "\n"); });
    p.exited = new Promise(r => p.once("exit", r));
    p.ask().then(first => resolve(Object.assign(p, { id: first.id })));
});

test("workers sharing a NODE_ID get different ids, and a slot is reused once its worker is gone", async () => {
    const a = await start(), b = await start();
    assert.strictEqual(a.id, "n");
    assert.strictEqual(b.id, "n-1");
    a.kill("SIGKILL"); await a.exited;                      //a crash, no clean release
    const c = await start();
    assert.strictEqual(c.id, "n");
    b.stdin.write("quit\n"); c.stdin.write("quit\n");
    await Promise.all([b.exited, c.exited]);
    const d = await start();                                //released cleanly: also free again
    assert.strictEqual(d.id, "n");
    d.stdin.write("quit\n"); await d.exited;
});

test("a running worker takes over the jobs and tasks of one that stopped, once", async () => {
    const a = await start(), b = await start();
    assert.deepStrictEqual([a.id, b.id], ["n", "n-1"]);
    await a.ask("work");
    a.kill("SIGKILL"); await a.exited;

    const r = await b.ask("adopt");
    assert.strictEqual(r.jobs, 1);
    assert.strictEqual(r.tasks, 1);
    assert.strictEqual(r.myJobs, 1);
    assert.ok(r.myTasks.includes("mine-n"), "the task of the stopped worker is now here");
    assert.ok(!r.taskFiles.includes("n"), "its file is gone");

    const again = await b.ask("adopt");
    assert.deepStrictEqual([again.jobs, again.tasks], [0, 0]);
    b.stdin.write("quit\n"); await b.exited;
});

test("a worker that is alive is left alone", async () => {
    const a = await start(), b = await start();
    await a.ask("work");
    const r = await b.ask("adopt");
    assert.deepStrictEqual([r.jobs, r.tasks, r.myJobs], [0, 0, 0]);
    a.kill("SIGKILL"); b.kill("SIGKILL");
    await Promise.all([a.exited, b.exited]);
    fs.rmSync(dir, { recursive: true, force: true });
});
