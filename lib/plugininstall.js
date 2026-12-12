// Installing and updating plugins on this worker. Used by services/worker/install.service.js.
//
// A plugin comes from a git repository, a zip file (uploaded, or from a URL), or a tar.gz (another worker).
// The way in is always the same:
//
//   1. the package is fetched and unpacked into a staging folder (temp/plugin-staging/), never into plugins/
//   2. it is checked: it has a logiks.json, a good folder name, no links, a sane size
//   3. a plugin of the same name, if replacing, is moved to temp/plugin-backups/
//   4. the package is moved into plugins/
//   5. its requirements are installed (npm packages of logiks.json "dependencies"), its database changes are
//      applied (the newest schema in dbschema/, when ENABLE_DBMIGRATION=true), and the plugin is loaded
//   6. if step 5 fails, the new folder is removed, the backup is put back, and the old plugin is loaded again
//
// A record of each install is kept in temp/plugin-installs/<plugin>.json: where it came from, the version, and
// the backup of what it replaced. "Restore last installation" puts that backup back.
// Database changes are not undone by a rollback. They only add or alter tables, see docs.
//
// Installing runs code of the package (the plugin itself, and npm packages), so it is off unless
// ENABLE_PLUGIN_INSTALL=true, and it needs ENABLE_FILE_EDIT=true like every change of plugin files.
// PLUGIN_INSTALL_HOSTS (comma separated) limits the hosts which packages may come from.
// Addresses of private networks are refused unless PLUGIN_INSTALL_ALLOW_PRIVATE=true.

"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const dns = require("dns");
const net = require("net");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { execFile } = require("child_process");

const GITOPS = require("./gitops");

const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RESERVED_PREFIX = ["z", "x", "y", "temp"];
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 300 * 1024 * 1024;
const MAX_FILES = 30000;
const KEEP_BACKUPS = 3;
const KEEP_HISTORY = 10;

function fail(message, status = 400, type = "INSTALL_FAILED", data) {
	return new LogiksError(message, status, type, data);
}

//-------------------------
// Paths
//-------------------------

const root = () => LOGIKS_CONFIG.ROOT_PATH;
const pluginsDir = () => path.join(root(), "plugins");
const tempDir = sub => path.join(root(), "temp", sub);
const stagingDir = () => tempDir("plugin-staging");
const backupsDir = () => tempDir("plugin-backups");
const recordsDir = () => tempDir("plugin-installs");
const trashDir = () => tempDir("plugins");

function assertEnabled() {
	if (process.env.ENABLE_PLUGIN_INSTALL !== "true") throw fail("Installing plugins is disabled on this worker (ENABLE_PLUGIN_INSTALL)", 403, "PLUGIN_INSTALL_DISABLED");
	if (process.env.ENABLE_FILE_EDIT !== "true") throw fail("File editing is disabled on this worker", 403, "FILE_EDIT_DISABLED");
}

function assertName(name) {
	if (typeof name !== "string" || !PLUGIN_NAME.test(name) || name === "node_modules" || RESERVED_PREFIX.includes(name.split("_")[0])) {
		throw fail("Invalid plugin name. Use letters, digits, - and _, and do not start with z_, x_, y_ or temp_", 400, "INVALID_PLUGIN_NAME", { plugin: name });
	}
}

//-------------------------
// Where a package may come from
//-------------------------

const allowPrivate = () => process.env.PLUGIN_INSTALL_ALLOW_PRIVATE === "true";

function isPrivateAddress(address) {
	if (net.isIPv4(address)) {
		const [a, b] = address.split(".").map(Number);
		return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
	}
	if (net.isIPv6(address)) {
		const a = address.toLowerCase();
		const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
		if (mapped) return isPrivateAddress(mapped[1]);
		return a === "::1" || a === "::" || /^(fc|fd|fe[89ab]|ff)/.test(a);
	}
	return true;
}

function assertHost(hostname) {
	const allowed = (process.env.PLUGIN_INSTALL_HOSTS || "").split(",").map(h => h.trim().toLowerCase()).filter(Boolean);
	if (allowed.length && !allowed.includes(hostname.toLowerCase())) throw fail(`Packages may only come from: ${allowed.join(", ")}`, 403, "HOST_NOT_ALLOWED", { host: hostname });
}

// Used when a connection is made, so a name which changes its address after the check is caught too
function guardedLookup(hostname, options, callback) {
	dns.lookup(hostname, options, (err, address, family) => {
		if (err) return callback(err);
		const list = Array.isArray(address) ? address : [{ address, family }];
		if (!allowPrivate() && list.some(a => isPrivateAddress(a.address))) return callback(new Error("Address is on a private network"));
		callback(null, address, family);
	});
}

async function assertPublicHost(hostname) {
	const bare = hostname.replace(/^\[|\]$/g, "");
	if (allowPrivate()) return;

	const addresses = net.isIP(bare) ? [{ address: bare }] : await dns.promises.lookup(bare, { all: true }).catch(() => { throw fail("The host name cannot be resolved", 400, "HOST_NOT_FOUND", { host: hostname }); });
	if (addresses.some(a => isPrivateAddress(a.address))) throw fail("Addresses of a private network are not allowed", 400, "PRIVATE_ADDRESS", { host: hostname });
}

// A package URL: https only. Git over ssh only when PLUGIN_INSTALL_ALLOW_SSH=true. No user or password in it.
async function checkUrl(text, { git = false } = {}) {
	let u;
	try { u = new URL(text); } catch (e) { throw fail("Invalid URL", 400, "INVALID_URL"); }

	const ssh = git && u.protocol === "ssh:" && process.env.PLUGIN_INSTALL_ALLOW_SSH === "true";
	if (u.protocol !== "https:" && !ssh) throw fail("Only https URLs are allowed", 400, "INVALID_URL");
	if (u.password || (u.username && !ssh)) throw fail("Do not put a user or password in the URL", 400, "INVALID_URL");

	assertHost(u.hostname);
	await assertPublicHost(u.hostname);
	return u;
}

// Downloads a file into memory, not more than maxBytes. Redirects are followed (3 at most) and each one is checked.
function download(urlText, maxBytes = MAX_PACKAGE_BYTES, redirects = 3) {
	return new Promise(async (resolve, reject) => {
		let u;
		try { u = await checkUrl(urlText); } catch (e) { return reject(e); }

		const req = https.request(u, { method: "GET", lookup: guardedLookup, timeout: 60000, headers: { "User-Agent": "Logiks-Worker" } }, res => {
			if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
				res.resume();
				if (redirects <= 0) return reject(fail("Too many redirects", 400, "TOO_MANY_REDIRECTS"));
				return resolve(download(new URL(res.headers.location, u).toString(), maxBytes, redirects - 1));
			}
			if (res.statusCode !== 200) { res.resume(); return reject(fail(`The server answered ${res.statusCode}`, 400, "DOWNLOAD_FAILED")); }
			if (Number(res.headers["content-length"]) > maxBytes) { res.resume(); return reject(fail("The package is too big", 413, "PACKAGE_TOO_BIG")); }

			const chunks = [];
			let size = 0;
			res.on("data", c => {
				size += c.length;
				if (size > maxBytes) { res.destroy(); return reject(fail("The package is too big", 413, "PACKAGE_TOO_BIG")); }
				chunks.push(c);
			});
			res.on("end", () => resolve(Buffer.concat(chunks)));
			res.on("error", reject);
		});
		req.on("timeout", () => req.destroy(new Error("Download timed out")));
		req.on("error", err => reject(err.code ? fail(err.message, 400, "DOWNLOAD_FAILED") : err));
		req.end();
	});
}

//-------------------------
// Unpacking
//-------------------------

function exec(cmd, args, options = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: 120000, maxBuffer: 32 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
			if (!err) return resolve(stdout);
			if (err.code === "ENOENT") return reject(fail(`${cmd} is not installed on this worker`, 501, "TOOL_MISSING"));
			reject(fail(String(stderr || err.message).trim().substring(0, 400), 400, "COMMAND_FAILED"));
		});
	});
}

function kindOf(buffer) {
	if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) return "zip";
	if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return "tgz";
	throw fail("The package is not a zip or tar.gz file", 400, "UNKNOWN_FORMAT");
}

// Names inside an archive which could write outside the folder
function assertSafeEntries(entries) {
	if (entries.length > MAX_FILES) throw fail("The package has too many files", 413, "TOO_MANY_FILES");
	for (const e of entries) {
		const name = e.replace(/\\/g, "/");
		if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..") || name.includes("\0")) {
			throw fail("The package has a file with an unsafe path", 400, "UNSAFE_PATH", { entry: e.substring(0, 100) });
		}
	}
}

// A listing with permissions (unzip -Z, tar -tv) shows a link by a first letter l (symbolic) or h (hard link)
function assertNoLinks(listing) {
	if (listing.some(line => /^[lh][rwx-]{9}/.test(line))) throw fail("The package contains a link, which is not allowed", 400, "LINK_IN_PACKAGE");
}

async function unpack(buffer, dest) {
	const kind = kindOf(buffer);
	const file = path.join(path.dirname(dest), `${path.basename(dest)}.pkg`);
	await fsp.writeFile(file, buffer, { mode: 0o600 });
	await fsp.mkdir(dest, { recursive: true });

	try {
		if (kind === "zip") {
			assertSafeEntries((await exec("unzip", ["-Z1", file])).split("\n").filter(Boolean));
			assertNoLinks((await exec("unzip", ["-Z", file])).split("\n"));
			await exec("unzip", ["-q", "-o", file, "-d", dest]);
		} else {
			assertSafeEntries((await exec("tar", ["-tzf", file])).split("\n").filter(Boolean));
			assertNoLinks((await exec("tar", ["-tvzf", file])).split("\n"));
			await exec("tar", ["-xzf", file, "-C", dest, "--no-same-owner", "--no-same-permissions"]);
		}
	} finally {
		await fsp.rm(file, { force: true });
	}
}

// Rejects links and measures the size. Folders which hold only the plugin are descended into by contentRoot.
async function inspect(dir) {
	let files = 0, bytes = 0;
	const walk = async d => {
		for (const e of await fsp.readdir(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isSymbolicLink()) throw fail("The package contains a link, which is not allowed", 400, "LINK_IN_PACKAGE", { entry: path.relative(dir, full) });
			if (e.isDirectory()) { if (e.name !== ".git") await walk(full); continue; }
			if (++files > MAX_FILES) throw fail("The package has too many files", 413, "TOO_MANY_FILES");
			bytes += (await fsp.stat(full)).size;
			if (bytes > MAX_UNPACKED_BYTES) throw fail("The package is too big when unpacked", 413, "PACKAGE_TOO_BIG");
		}
	};
	await walk(dir);
	return { files, bytes };
}

// A package from GitHub has one folder around everything (repo-main/). The plugin is inside it.
async function contentRoot(dir) {
	if (fs.existsSync(path.join(dir, "logiks.json"))) return dir;

	const entries = (await fsp.readdir(dir, { withFileTypes: true })).filter(e => !e.name.startsWith("__MACOSX"));
	if (entries.length === 1 && entries[0].isDirectory() && fs.existsSync(path.join(dir, entries[0].name, "logiks.json"))) return path.join(dir, entries[0].name);

	throw fail("The package has no logiks.json, it is not a plugin", 400, "NOT_A_PLUGIN");
}

function readConfig(dir) {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, "logiks.json"), "utf8"));
	} catch (e) {
		throw fail("logiks.json is not valid JSON", 400, "INVALID_LOGIKS_JSON");
	}
}

//-------------------------
// Records and backups
//-------------------------

function readRecord(name) {
	try { return JSON.parse(fs.readFileSync(path.join(recordsDir(), `${name}.json`), "utf8")); } catch (e) { return null; }
}

function writeRecord(name, record) {
	fs.mkdirSync(recordsDir(), { recursive: true });
	fs.writeFileSync(path.join(recordsDir(), `${name}.json`), JSON.stringify(record, null, 2));
}

function listRecords() {
	if (!fs.existsSync(recordsDir())) return [];
	return fs.readdirSync(recordsDir()).filter(f => f.endsWith(".json")).map(f => readRecord(f.slice(0, -5))).filter(Boolean);
}

// Old backups of one plugin are removed, the newest KEEP_BACKUPS stay
async function pruneBackups(name) {
	if (!fs.existsSync(backupsDir())) return;
	const own = (await fsp.readdir(backupsDir())).filter(f => f.startsWith(`${name}-`) && /-\d+$/.test(f)).sort();
	for (const f of own.slice(0, Math.max(0, own.length - KEEP_BACKUPS))) await fsp.rm(path.join(backupsDir(), f), { recursive: true, force: true });
}

//-------------------------
// The steps after a package is in place
//-------------------------

// npm packages which logiks.json of the plugins ask for, and are not installed yet. "core" is the platform itself.
async function installRequirements(config) {
	if (process.env.ENABLE_PLUGINS_INSTALL_DEPS !== "true") return { installed: [], skipped: "ENABLE_PLUGINS_INSTALL_DEPS is not true" };

	const wanted = { ...(config.dependencies || {}) };
	delete wanted.core;

	const pkgFile = path.join(pluginsDir(), "package.json");
	const current = (() => { try { return JSON.parse(fs.readFileSync(pkgFile, "utf8")); } catch (e) { return { name: "plugin-runtime", private: true, dependencies: {} }; } })();
	const missing = Object.entries(wanted).filter(([k, v]) => current.dependencies?.[k] !== v);
	if (!missing.length) return { installed: [] };

	for (const [name] of missing) {
		if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name)) throw fail(`Not a valid npm package name: ${name}`, 400, "INVALID_DEPENDENCY");
	}

	const next = { ...current, dependencies: { ...(current.dependencies || {}), ...Object.fromEntries(missing) } };
	fs.writeFileSync(pkgFile, JSON.stringify(next, null, 2));

	// Scripts of packages do not run, so a package cannot run code during its installation
	await exec("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: pluginsDir(), timeout: 600000 });

	return { installed: missing.map(([k, v]) => `${k}@${v}`) };
}

async function migrate(name) {
	if (process.env.ENABLE_DBMIGRATION !== "true") return { ran: false, skipped: "ENABLE_DBMIGRATION is not true" };
	if (!global.BASEAPP?.runPluginMigration) return { ran: false, skipped: "no migration available" };

	await BASEAPP.runPluginMigration(name);
	return { ran: true };
}

// Everything after the files are in place. Throws when the plugin does not end up loaded.
async function activate(broker, name, config) {
	const steps = {};
	steps.requirements = await installRequirements(config);
	steps.migration = await migrate(name);

	const result = await PLUGINS.reloadPlugin(broker, name);
	if (!result.loaded) throw fail("The plugin did not load. Check its logiks.json and api.js", 422, "PLUGIN_NOT_LOADED");
	steps.load = result;

	return steps;
}

//-------------------------
// Install
//-------------------------

function newStaging() {
	const dir = path.join(stagingDir(), crypto.randomBytes(8).toString("hex"));
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function nameFromUrl(urlText) {
	try { return path.basename(new URL(urlText).pathname).replace(/\.(git|zip|tar\.gz|tgz)$/i, ""); } catch (e) { return ""; }
}

// source: { type: "repo", url, ref } | { type: "url", url } | { type: "archive", buffer, filename }
async function install(broker, { source, name, replace = false, by }) {
	assertEnabled();

	const staging = newStaging();
	const content = path.join(staging, "content");
	let origin;

	try {
		if (source.type === "repo") {
			const u = await checkUrl(source.url, { git: true });
			if (source.ref && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(source.ref)) throw fail("Invalid branch or tag name", 400, "INVALID_REF");

			await GITOPS.clone(u.toString(), content, source.ref);
			origin = { type: "repo", url: GITOPS.redact(u.toString()), ref: source.ref || null };
			name = name || nameFromUrl(u.toString());
		} else {
			const buffer = source.type === "url" ? await download(source.url) : source.buffer;
			if (!buffer || !buffer.length) throw fail("The package is empty", 400, "EMPTY_PACKAGE");
			if (buffer.length > MAX_PACKAGE_BYTES) throw fail("The package is too big", 413, "PACKAGE_TOO_BIG");

			await unpack(buffer, content);
			origin = source.type === "url"
				? { type: "url", url: GITOPS.redact(source.url) }
				: { type: source.from || "archive", filename: source.filename || null, from: source.from || null };
			if (source.type === "url") name = name || nameFromUrl(source.url);
			else name = name || (source.filename || "").replace(/\.(zip|tar\.gz|tgz)$/i, "");
		}

		const pluginRoot = await contentRoot(content);
		await inspect(pluginRoot);
		const config = readConfig(pluginRoot);

		assertName(name);

		const target = path.join(pluginsDir(), name);
		const disabled = path.join(pluginsDir(), `z_${name}`);
		if (fs.existsSync(disabled)) throw fail("A disabled plugin with this name exists. Enable or delete it first.", 409, "PLUGIN_DISABLED_EXISTS", { plugin: name });

		const existed = fs.existsSync(target);
		if (existed && !replace) throw fail("A plugin with this name already exists", 409, "PLUGIN_EXISTS", { plugin: name });

		// A repository keeps its .git so it can be updated later. Only the commit is noted here.
		const commit = GITOPS.isRepo(pluginRoot) ? (await GITOPS.info(pluginRoot).catch(() => ({}))).commit : null;

		// Swap: the old one is kept as a backup, the new one takes its place
		let backup = null;
		if (existed) {
			await fsp.mkdir(backupsDir(), { recursive: true });
			backup = `${name}-${Date.now()}`;
			await fsp.rename(target, path.join(backupsDir(), backup));
		}
		await fsp.rename(pluginRoot, target);

		let steps;
		try {
			steps = await activate(broker, name, config);
		} catch (err) {
			// Back to what was there before
			await fsp.rm(target, { recursive: true, force: true });
			if (backup) await fsp.rename(path.join(backupsDir(), backup), target);
			await PLUGINS.reloadPlugin(broker, name).catch(() => {});
			err.message += backup ? " (the previous version was put back)" : " (the plugin was removed)";
			throw err;
		}

		const previous = readRecord(name);
		const entry = { at: new Date().toISOString(), by: by || null, version: config.version || null, commit, source: origin, backup };
		writeRecord(name, {
			name,
			current: entry,
			history: [entry, ...(previous?.history || [])].slice(0, KEEP_HISTORY)
		});
		await pruneBackups(name);

		return { status: "success", plugin: name, version: config.version || null, replaced: existed, backup, steps };
	} finally {
		await fsp.rm(staging, { recursive: true, force: true });
	}
}

// Puts back what an install or update replaced
async function restoreLast(broker, name, by) {
	assertEnabled();
	assertName(name);

	const record = readRecord(name);
	const backup = record?.current?.backup;
	if (!backup || !fs.existsSync(path.join(backupsDir(), backup))) {
		throw fail("There is no earlier version of this plugin to go back to", 404, "NO_PREVIOUS_VERSION", { plugin: name });
	}

	const target = path.join(pluginsDir(), name);
	const replaced = `${name}-${Date.now()}`;
	await fsp.mkdir(backupsDir(), { recursive: true });
	if (fs.existsSync(target)) await fsp.rename(target, path.join(backupsDir(), replaced));
	await fsp.rename(path.join(backupsDir(), backup), target);

	const config = readConfig(target);
	let steps;
	try {
		steps = await activate(broker, name, config);
	} catch (err) {
		// The restored copy failed, so the newer one is put back
		await fsp.rm(target, { recursive: true, force: true });
		if (fs.existsSync(path.join(backupsDir(), replaced))) await fsp.rename(path.join(backupsDir(), replaced), target);
		await PLUGINS.reloadPlugin(broker, name).catch(() => {});
		err.message += " (the newer version was put back)";
		throw err;
	}

	const entry = { at: new Date().toISOString(), by: by || null, version: config.version || null, commit: null, source: { type: "restore", from: record.current.at }, backup: replaced };
	writeRecord(name, { name, current: entry, history: [entry, ...(record.history || [])].slice(0, KEEP_HISTORY) });

	return { status: "success", plugin: name, version: config.version || null, steps };
}

//-------------------------
// Packing a plugin to move it to another worker
//-------------------------

async function pack(name, from = "plugins", deleted) {
	let dir;
	if (from === "trash") {
		if (!deleted || path.basename(deleted) !== deleted || !/^[A-Za-z0-9][A-Za-z0-9_-]*-\d+$/.test(deleted)) throw fail("Invalid name of a deleted plugin", 400, "INVALID_DELETED");
		dir = path.join(trashDir(), deleted);
		name = name || deleted.replace(/-\d+$/, "");
	} else {
		if (typeof name !== "string" || !PLUGIN_NAME.test(name)) throw fail("Invalid plugin name", 400, "INVALID_PLUGIN_NAME");
		dir = path.join(pluginsDir(), name);
	}
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw fail("Plugin not found", 404, "PLUGIN_NOT_FOUND", { plugin: name });

	const buffer = await new Promise((resolve, reject) => {
		execFile("tar", ["-czf", "-", "--exclude=node_modules", "--exclude=.git", "-C", dir, "."], { encoding: "buffer", maxBuffer: MAX_PACKAGE_BYTES, timeout: 120000 }, (err, stdout) => {
			if (err) return reject(fail(err.code === "ENOENT" ? "tar is not installed on this worker" : "The plugin is too big to move, or could not be packed", 413, "PACK_FAILED"));
			resolve(stdout);
		});
	});

	return { name, size: buffer.length, content: buffer.toString("base64") };
}

module.exports = { install, restoreLast, pack, listRecords, readRecord, readConfig, assertEnabled, assertName, fail, backupsDir, recordsDir, activate, writeRecord, KEEP_HISTORY, MAX_PACKAGE_BYTES };
