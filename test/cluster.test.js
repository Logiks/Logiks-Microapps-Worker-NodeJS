//The whole worker on a real broker, next to a stand-in AppServer, one in-process transporter. The scenario is in
//fixtures/cluster_child.js, it runs in its own process because it starts the real index.js and its timers.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-"));
const run = spawnSync(process.execPath, [path.join(__dirname, "fixtures", "cluster_child.js"), root], { encoding: "utf8", timeout: 90_000 });
fs.rmSync(root, { recursive: true, force: true });

const line = (run.stdout || "").split("\n").find(l => l.startsWith("RESULTS "));
const results = line ? JSON.parse(line.slice(8)) : [{ name: "the scenario ran", ok: false, error: `no result\n${run.stdout}\n${run.stderr}`.slice(-1500) }];

for (const r of results) {
    test(r.name, () => assert.ok(r.ok, r.error));
}
