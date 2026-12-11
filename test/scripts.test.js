const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const script = path.join(__dirname, "..", "scripts", "new-plugin.js");
const make = (dir, ...args) => spawnSync(process.execPath, [script, ...args, "--dir", dir], { encoding: "utf8" });

test("new-plugin makes a plugin whose own tests pass", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "newplugin-"));
    const made = make(dir, "inventory");
    assert.equal(made.status, 0, made.stderr);

    const files = ["logiks.json", "routes.json", "api.js", "tests/api.test.js"].map(f => path.join(dir, "inventory", f));
    assert.ok(files.every(f => fs.existsSync(f)));
    assert.equal(JSON.parse(fs.readFileSync(files[0], "utf8")).name, "inventory");
    assert.match(fs.readFileSync(files[1], "utf8"), /INVENTORY\.create/, "routes point at the upper case id");

    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;                 //this is a separate test run
    const run = spawnSync(process.execPath, ["--test", files[3]], { encoding: "utf8", env });
    assert.match(run.stdout, /# pass 2/);
    assert.match(run.stdout, /# fail 0/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("new-plugin refuses bad names and existing folders", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "newplugin-bad-"));
    for (const name of ["Notes", "my-plugin", "1st", "tasks", "worker", "z_notes", "temp_x"]) {
        assert.equal(make(dir, name).status, 1, name);
    }
    assert.equal(make(dir).status, 1, "no name");
    assert.equal(make(dir, "ok_one").status, 0);
    assert.equal(make(dir, "ok_one").status, 1, "already there");
    assert.deepEqual(fs.readdirSync(dir), ["ok_one"], "nothing else was made");
    fs.rmSync(dir, { recursive: true, force: true });
});
