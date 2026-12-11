const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// A worker with one plugin, loaded the way index.js does it, on a real broker without a transporter
const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugins-"));
const repo = path.join(__dirname, "..");
fs.mkdirSync(path.join(root, "plugins", "p1", "components"), { recursive: true });
fs.writeFileSync(path.join(root, "plugins", "p1", "logiks.json"), JSON.stringify({ name: "p1" }));

global._ = require("lodash");
global.fs = fs;
global.path = path;
global.LOGIKS_CONFIG = { ROOT_PATH: root };
for (const f of fs.readdirSync(path.join(repo, "helpers"))) {
    if (f.endsWith(".js")) global[f.replace(".js", "").toUpperCase()] = require(path.join(repo, "helpers", f));
}
const { ServiceBroker } = require("moleculer");
const broker = new ServiceBroker({ logger: false });
const comp = file => path.join(root, "plugins", "p1", "components", file);
const source = (file, params) => broker.call("p1.source", { folder: "components", file, ...params });
const makeOlder = file => { const t = new Date(Date.now() - 5000); fs.utimesSync(file, t, t); };     //as if it was made before the edit

test.before(async () => {
    await PLUGINS.loadPlugins(broker);
    await PLUGINS.activatePlugins(broker);
    await broker.start();
});
after(async () => { await broker.stop(); fs.rmSync(root, { recursive: true, force: true }); });

test("source compiles a .jsx and saves the .js next to it", async () => {
    fs.writeFileSync(comp("c.jsx"), "export default function C() { return <div>one</div>; }");
    assert.match(await source("c.js"), /one/);
    assert.ok(fs.existsSync(comp("c.js")));
});

test("editing the .jsx makes the .js again, on the next request", async () => {
    makeOlder(comp("c.js"));
    fs.writeFileSync(comp("c.jsx"), "export default function C() { return <div>two</div>; }");
    const out = await source("c.js");
    assert.match(out, /two/);
    assert.match(fs.readFileSync(comp("c.js"), "utf8"), /two/, "the saved .js was replaced");
});

test("an unchanged .jsx is not compiled again", async () => {
    const before = fs.statSync(comp("c.js")).mtimeMs;
    await source("c.js");
    assert.equal(fs.statSync(comp("c.js")).mtimeMs, before);
});

test("a .js with no .jsx is a hand written file and is left alone", async () => {
    fs.writeFileSync(comp("plain.js"), "var hand = 'written';");
    assert.equal(await source("plain.js"), "var hand = 'written';");
});

test("the name with _mapp finds the .jsx too", async () => {
    fs.writeFileSync(comp("m.jsx"), "export default function M() { return <b>mapp</b>; }");
    assert.match(await source("m_mapp.js"), /mapp/);
    makeOlder(comp("m.js"));
    fs.writeFileSync(comp("m.jsx"), "export default function M() { return <b>mapp2</b>; }");
    assert.match(await source("m_mapp.js"), /mapp2/);
});
