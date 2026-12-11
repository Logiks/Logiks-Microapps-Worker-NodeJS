#!/usr/bin/env node
//Makes a new plugin folder with a working example: logiks.json, routes.json, api.js and a test.
//
//  npm run new-plugin -- notes
//  npm run new-plugin -- notes --dir /somewhere/plugins     (default: plugins/ of this worker)
//
//The name is the folder name of the plugin: lowercase letters, digits and underscore, starting with a letter.
//Guide: docs/Readme_plugins.md

const fs = require("fs");
const path = require("path");

//Names which would replace a worker helper (the plugin id becomes an upper case global) or a cluster service
const RESERVED = ["worker", "system", "activity", "baseapp", "boostrap", "commons", "eventlog", "expressbridge", "jitcompiler", "longjobs", "plugins", "tasks"];
const OFF_PREFIXES = ["z", "x", "y", "temp"];

const args = process.argv.slice(2);
const dirFlag = args.indexOf("--dir");
const pluginsDir = path.resolve(dirFlag >= 0 ? args.splice(dirFlag, 2)[1] || "" : path.join(__dirname, "..", "plugins"));
const id = args.find(a => !a.startsWith("--"));

function fail(message) {
    console.error(`\x1b[31m${message}\x1b[0m`);
    process.exit(1);
}

if (!id) fail("Give the name of the plugin: npm run new-plugin -- notes");
if (!/^[a-z][a-z0-9_]*$/.test(id)) fail(`'${id}' is not a good plugin name. Use lowercase letters, digits and underscore, starting with a letter`);
if (RESERVED.includes(id)) fail(`'${id}' is taken by the worker itself, choose another name`);
if (OFF_PREFIXES.includes(id.split("_")[0])) fail(`'${id}' starts with '${id.split("_")[0]}_', the worker ignores such folders`);

const target = path.join(pluginsDir, id);
if (fs.existsSync(target)) fail(`${target} already exists`);

const CONTROLLER = id.toUpperCase();

const files = {
    "logiks.json": JSON.stringify({
        name: id,
        version: "1.0",
        description: `The ${id} plugin`,
        type: "modules",
        private: true,
        dependencies: {},
        policies: { [`${id}.view.access`]: "true", [`${id}.create.access`]: "false" }
    }, null, 4) + "\n",

    "routes.json": JSON.stringify({
        enabled: true,
        routes: {
            "/": {
                method: "POST",
                description: "Add an item",
                data: `${CONTROLLER}.create`,
                params: { title: "string", body: { type: "string", optional: true } }
            },
            "/list": { method: "GET", data: `${CONTROLLER}.list` },
            "/item/:id": { method: "GET", data: `${CONTROLLER}.get`, params: { id: "string" } },
            "/ping": { method: "GET", data: { pong: true } }
        },
        events: {}
    }, null, 4) + "\n",

    "api.js": `// Kept in memory, so it is lost on restart. A real plugin keeps its data in a database.
// Everything exported here is also callable by the other plugins of the cluster, keep helpers out of module.exports.
const ITEMS = new Map();
let nextId = 1;

module.exports = {

    create: async function (params, ctx) {
        const item = { id: String(nextId++), title: params.title, body: params.body || "", createdAt: Date.now() };
        ITEMS.set(item.id, item);
        return item;
    },

    list: async function () {
        return Array.from(ITEMS.values());
    },

    get: async function (params) {
        const item = ITEMS.get(params.id);
        if (!item) throw new LogiksError("Not found", 404, "NOT_FOUND");
        return item;
    }
};
`,

    "tests/api.test.js": `const { test } = require("node:test");
const assert = require("node:assert");

// The worker provides this global, a test has to do it itself
global.LogiksError = class extends Error {
    constructor(message, code, type) { super(message); this.code = code; this.type = type; }
};
const api = require("../api.js");

test("create and get", async () => {
    const item = await api.create({ title: "First" }, {});
    assert.equal((await api.get({ id: item.id })).title, "First");
});

test("an unknown id is a 404", async () => {
    await assert.rejects(() => api.get({ id: "nope" }), err => err.code === 404 && err.type === "NOT_FOUND");
});
`
};

for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), content);
}

console.log(`\x1b[32mCreated ${target}\x1b[0m`);
console.log(Object.keys(files).map(f => `  ${id}/${f}`).join("\n"));
console.log(`
Next:
  node --test ${path.relative(process.cwd(), path.join(target, "tests", "api.test.js"))}     run its tests
  npm start                                         the worker loads it (routes at /api/services/${id}/...)
  PLUGINS_WATCH=true npm start                      while developing: saving a file reloads the plugin
Read docs/Readme_plugins.md to go on.`);
