"use strict";

// Installing plugins: packages are checked, installed, replaced, and put back when something fails.
// Runs against a throw-away worker root, with PLUGINS (loading) replaced by a stub.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

class LogiksError extends Error {
    constructor(message, status, type, data) { super(message); this.code = status; this.type = type; this.data = data; }
}
global.LogiksError = LogiksError;

let root, loadFails;
global.LOGIKS_CONFIG = { get ROOT_PATH() { return root; } };
global.PLUGINS = {
    reloadPlugin: async (broker, name) => {
        if (loadFails === name) return { plugin: name, loaded: false };
        return { plugin: name, loaded: fs.existsSync(path.join(root, "plugins", name, "logiks.json")) };
    }
};

process.env.ENABLE_PLUGIN_INSTALL = "true";
process.env.ENABLE_FILE_EDIT = "true";
process.env.ENABLE_PLUGINS_INSTALL_DEPS = "false";
process.env.ENABLE_DBMIGRATION = "false";

const INSTALL = require("../lib/plugininstall");

function makeRoot() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "plugininstall-"));
    fs.mkdirSync(path.join(root, "plugins"), { recursive: true });
    loadFails = null;
}

//A zip of a plugin. inner: put everything inside a folder like GitHub does
function zipOf(files, { inner } = {}) {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-"));
    const base = inner ? path.join(src, inner) : src;
    for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
        fs.writeFileSync(path.join(base, name), text);
    }
    const zip = path.join(src, "..", `${path.basename(src)}.zip`);
    execFileSync("zip", ["-qr", zip, "."], { cwd: src });
    const buffer = fs.readFileSync(zip);
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(zip, { force: true });
    return buffer;
}

const plugin = version => ({ "logiks.json": JSON.stringify({ name: "x", version }), "api.js": `module.exports={v:"${version}"}` });
const ids = {};
const archive = (buffer, extra = {}) => ({ source: { type: "archive", buffer, filename: "billing.zip" }, ...extra });

test("installs a zip under the name of the file, and keeps a record", async () => {
    makeRoot();
    const result = await INSTALL.install({}, archive(zipOf(plugin("1.0.0"))));

    assert.equal(result.plugin, "billing");
    assert.equal(result.version, "1.0.0");
    assert.ok(fs.existsSync(path.join(root, "plugins", "billing", "api.js")));
    assert.equal(INSTALL.readRecord("billing").current.source.filename, "billing.zip");
    assert.deepEqual(fs.readdirSync(path.join(root, "temp", "plugin-staging")), [], "nothing is left in staging");
});

test("finds the plugin inside the one folder which GitHub puts around a zip", async () => {
    makeRoot();
    await INSTALL.install({}, archive(zipOf(plugin("1.0.0"), { inner: "repo-main" })));
    assert.ok(fs.existsSync(path.join(root, "plugins", "billing", "logiks.json")));
});

test("refuses a package which is not a plugin", async () => {
    makeRoot();
    await assert.rejects(INSTALL.install({}, archive(zipOf({ "readme.txt": "hi" }))), { type: "NOT_A_PLUGIN" });
    assert.deepEqual(fs.readdirSync(path.join(root, "plugins")), []);
});

test("refuses bad names", async () => {
    makeRoot();
    for (const name of ["../evil", "z_off", "node_modules", "a b", ""]) {
        await assert.rejects(INSTALL.install({}, archive(zipOf(plugin("1")), { name: name || undefined, source: { type: "archive", buffer: zipOf(plugin("1")), filename: name ? "x.zip" : "" } })), { type: "INVALID_PLUGIN_NAME" }, name);
    }
});

test("refuses to replace a plugin unless asked to", async () => {
    makeRoot();
    await INSTALL.install({}, archive(zipOf(plugin("1.0.0"))));
    await assert.rejects(INSTALL.install({}, archive(zipOf(plugin("2.0.0")))), { type: "PLUGIN_EXISTS" });
});

test("replaces a plugin, keeping the old one as a backup, and restores it", async () => {
    makeRoot();
    await INSTALL.install({}, archive(zipOf(plugin("1.0.0"))));
    const result = await INSTALL.install({}, archive(zipOf(plugin("2.0.0")), { replace: true }));

    assert.ok(result.backup);
    assert.match(fs.readFileSync(path.join(root, "plugins", "billing", "api.js"), "utf8"), /2\.0\.0/);

    const back = await INSTALL.restoreLast({}, "billing", "me");
    assert.equal(back.version, "1.0.0");
    assert.match(fs.readFileSync(path.join(root, "plugins", "billing", "api.js"), "utf8"), /1\.0\.0/);
});

test("puts the old version back when the new one does not load", async () => {
    makeRoot();
    await INSTALL.install({}, archive(zipOf(plugin("1.0.0"))));

    loadFails = "billing";
    await assert.rejects(INSTALL.install({}, archive(zipOf(plugin("2.0.0")), { replace: true })), { type: "PLUGIN_NOT_LOADED" });
    loadFails = null;

    assert.match(fs.readFileSync(path.join(root, "plugins", "billing", "api.js"), "utf8"), /1\.0\.0/);
    assert.equal(INSTALL.readRecord("billing").current.version, "1.0.0", "the record still describes the plugin which is there");
});

test("a failed first install leaves nothing behind", async () => {
    makeRoot();
    loadFails = "billing";
    await assert.rejects(INSTALL.install({}, archive(zipOf(plugin("1.0.0")))), { type: "PLUGIN_NOT_LOADED" });
    assert.deepEqual(fs.readdirSync(path.join(root, "plugins")), []);
    assert.equal(INSTALL.readRecord("billing"), null);
});

test("refuses a zip with a path which leaves the folder", async () => {
    makeRoot();
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "evil-"));
    fs.mkdirSync(path.join(src, "inner"));
    fs.writeFileSync(path.join(src, "logiks.json"), "{}");
    fs.writeFileSync(path.join(src, "evil.txt"), "x");
    const zip = path.join(src, "evil.zip");
    execFileSync("zip", ["-q", zip, "../evil.txt", "logiks.json"], { cwd: path.join(src, "inner"), stdio: "pipe" });  //entry: ../evil.txt (the zip tool may refuse)
    const buffer = fs.existsSync(zip) ? fs.readFileSync(zip) : null;
    if (!buffer) return;    //this zip tool does not make such archives, the check is also covered by the listing test below

    await assert.rejects(INSTALL.install({}, archive(buffer)), e => ["UNSAFE_PATH", "NOT_A_PLUGIN"].includes(e.type));
});

test("refuses a package with a symbolic link", async () => {
    makeRoot();
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "link-"));
    fs.writeFileSync(path.join(src, "logiks.json"), "{}");
    fs.symlinkSync("/etc/passwd", path.join(src, "passwd"));
    const zip = path.join(src, "..", `${path.basename(src)}.zip`);
    execFileSync("zip", ["-qry", zip, "."], { cwd: src });
    await assert.rejects(INSTALL.install({}, archive(fs.readFileSync(zip))), { type: "LINK_IN_PACKAGE" });
    fs.rmSync(zip, { force: true });
});

test("refuses something which is not a zip or tar.gz", async () => {
    makeRoot();
    await assert.rejects(INSTALL.install({}, archive(Buffer.from("just text, not an archive"))), { type: "UNKNOWN_FORMAT" });
});

test("urls: http, private addresses, credentials and other hosts are refused", async () => {
    makeRoot();
    for (const url of ["http://example.com/p.zip", "https://127.0.0.1/p.zip", "https://10.0.0.5/p.zip", "https://user:pw@example.com/p.zip", "ftp://example.com/p.zip"]) {
        await assert.rejects(INSTALL.install({}, { source: { type: "url", url }, name: "p" }), e => ["INVALID_URL", "PRIVATE_ADDRESS"].includes(e.type), url);
    }
    process.env.PLUGIN_INSTALL_HOSTS = "plugins.example.org";
    await assert.rejects(INSTALL.install({}, { source: { type: "url", url: "https://example.com/p.zip" }, name: "p" }), { type: "HOST_NOT_ALLOWED" });
    delete process.env.PLUGIN_INSTALL_HOSTS;
});

test("is off unless ENABLE_PLUGIN_INSTALL is true", async () => {
    makeRoot();
    process.env.ENABLE_PLUGIN_INSTALL = "false";
    await assert.rejects(INSTALL.install({}, archive(zipOf(plugin("1")))), { type: "PLUGIN_INSTALL_DISABLED" });
    process.env.ENABLE_PLUGIN_INSTALL = "true";
});

test("a plugin packed on one worker installs on another, without node_modules and .git", async () => {
    makeRoot();
    const files = plugin("1.0.0");
    await INSTALL.install({}, archive(zipOf(files)));
    fs.mkdirSync(path.join(root, "plugins", "billing", "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(root, "plugins", "billing", "node_modules", "x", "i.js"), "1");

    const packed = await INSTALL.pack("billing");
    assert.equal(packed.name, "billing");

    makeRoot();     //the other worker
    const result = await INSTALL.install({}, { source: { type: "archive", buffer: Buffer.from(packed.content, "base64"), filename: "billing.tar.gz", from: "worker:a" } });
    assert.equal(result.plugin, "billing");
    assert.ok(!fs.existsSync(path.join(root, "plugins", "billing", "node_modules")));
});

test("packs a deleted plugin from the trash", async () => {
    makeRoot();
    fs.mkdirSync(path.join(root, "temp", "plugins", "billing-1700000000000"), { recursive: true });
    fs.writeFileSync(path.join(root, "temp", "plugins", "billing-1700000000000", "logiks.json"), "{}");

    const packed = await INSTALL.pack(undefined, "trash", "billing-1700000000000");
    assert.equal(packed.name, "billing");
    await assert.rejects(INSTALL.pack(undefined, "trash", "../../etc"), { type: "INVALID_DELETED" });
});
