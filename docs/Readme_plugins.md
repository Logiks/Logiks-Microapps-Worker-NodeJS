# Developing logiks plugins

This guide takes you from nothing to a working plugin. Read sections 1 and 2, build the example, and you
can start your own. The rest is reference to come back to.

Based on the worker code in this repository ([helpers/plugins.js](../helpers/plugins.js) and friends) and the
plugins in [plugins/](../plugins/). Things that the **AppServer** or its front end decide (how a form or
report file is drawn, how a policy is checked) are not defined here, and the guide says so where it matters.

## 1. What a plugin is

A **plugin** (a *microapp*) is a folder in [plugins/](../plugins/). Drop it in, restart the worker, and it
is live: its API, its screens and its menus show up in the AppServer. No change to the worker itself. While you
develop, the worker can even reload the plugin whenever you save (section 10).

A plugin can have any of these parts, and only `logiks.json` is required:

| Part | What it gives you |
| --- | --- |
| `api.js` | Your server code: functions you can call over HTTP and from other plugins |
| `routes.json` | Which URL runs which function |
| `forms/`, `pages/`, `reports/`, `dashboards/`, `components/`, `menus/`, `www/` | Screens and files the front end asks the worker for |
| `dbschema/` | The tables the plugin needs |
| background work | Long jobs and scheduled tasks, see section 8 |

### How a request travels

```
Browser ──► AppServer (gateway) ──► Worker (this repo) ──► your plugin
             login, access check      Moleculer, over Redis     routes.json ─► api.js function
```

- The worker has **no web server**. Requests arrive from the AppServer as Moleculer calls over the
  transporter (Redis) and the worker answers them.
- A route `/list` of plugin `notes` is reached at `/api/services/notes/list` on the AppServer.
- Login, tokens and access checks happen on the AppServer. By the time your function runs, the request
  was already let in. Your function can read who the user is, see section 6.
- Many workers can run at once, each with its own set of plugins. The AppServer picks one.

## 2. Build your first plugin

You need Node.js (22 was used to test this guide) and this repository. We build a small **notes** plugin: add a note, list
notes, get one note.

### 2.1 Set up the worker

```bash
npm install
cp env_sample .env          # set TRANSPORTER (Redis), NODE_ID and CLUSTER_TOKEN, see the main Readme
```

The worker connects to the AppServer through the transporter, so Redis must be running and the settings
must match the AppServer (see [Readme.md](../Readme.md)). Plugins are loaded and checked before it connects,
so you see load errors in the console even while the AppServer is not up. The worker keeps trying to register
with the AppServer every 5 seconds.

### 2.2 Create the folder

**Shortcut:** `npm run new-plugin -- notes` makes the folder with these three files and a test already in it (its
example items are called "items" instead of "notes"). Read on to know what each file does, or run it and jump to 2.3.

Make `plugins/notes/` with three files. The folder name is the plugin id. Use lowercase letters, digits and
underscores, starting with a letter (more in section 11).

**`plugins/notes/logiks.json`**

```json
{
    "name": "notes",
    "version": "1.0",
    "description": "Simple notes",
    "type": "modules",
    "private": true,
    "dependencies": {},
    "policies": {
        "notes.view.access": "true",
        "notes.create.access": "false"
    }
}
```

**`plugins/notes/routes.json`**

```json
{
    "enabled": true,
    "routes": {
        "/": {
            "method": "POST",
            "description": "Add a note",
            "data": "NOTES.create",
            "params": { "title": "string", "body": { "type": "string", "optional": true } }
        },
        "/list": { "method": "GET", "data": "NOTES.list" },
        "/item/:id": { "method": "GET", "data": "NOTES.get", "params": { "id": "string" } },
        "/ping": { "method": "GET", "data": { "pong": true } }
    },
    "events": {
        "notes.cleared": { "data": "NOTES.onCleared" }
    }
}
```

**`plugins/notes/api.js`**

```js
// Kept in memory, so it is lost on restart. A real plugin keeps its data in a database, see section 6.
const NOTES = new Map();
let nextId = 1;

module.exports = {

    create: async function (params, ctx) {
        const note = { id: String(nextId++), title: params.title, body: params.body || "", createdAt: Date.now() };
        NOTES.set(note.id, note);
        return note;
    },

    list: async function () {
        return Array.from(NOTES.values());
    },

    get: async function (params) {
        const note = NOTES.get(params.id);
        if (!note) throw new LogiksError("Note not found", 404, "NOTE_NOT_FOUND");
        return note;
    },

    // Runs when the event "notes.cleared" is sent in the cluster
    onCleared: async function () {
        NOTES.clear();
        return true;
    }
};
```

### 2.3 Run it

```bash
npm start
```

Look for these lines in the console. If `Plugin not loaded notes ...` shows instead, read the reason on that line.

```
Activating Plugin - notes
All Plugins Loaded and Activated
```

Then call it through the AppServer (use your AppServer address and a valid login):

```bash
curl -X POST  https://<appserver>/api/services/notes        -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"title":"Buy milk"}'
curl          https://<appserver>/api/services/notes/list   -H "Authorization: Bearer <token>"
curl          https://<appserver>/api/services/notes/item/1 -H "Authorization: Bearer <token>"
```

Every route answers with the same wrapper, with your function's return value as `results`:

```json
{ "status": "okay", "results": { "id": "1", "title": "Buy milk", "body": "", "createdAt": 1790000000000 } }
```

`notes/item/99` gives the 404 `NOTE_NOT_FOUND` error you threw. A `POST` without `title` is turned down
before your function runs, because of `params`.

### 2.4 Test it without the AppServer

`api.js` is plain functions, so test them directly. Put this in `plugins/notes/tests/api.test.js` and run
`node --test plugins/notes/tests/api.test.js`:

**`plugins/notes/tests/api.test.js`**

```js
const { test } = require("node:test");
const assert = require("node:assert");

// The worker provides this global, a test has to do it itself
global.LogiksError = class extends Error {
    constructor(message, code, type) { super(message); this.code = code; this.type = type; }
};
const api = require("../api.js");

test("create and get a note", async () => {
    const note = await api.create({ title: "Buy milk" }, {});
    assert.equal((await api.get({ id: note.id })).title, "Buy milk");
});

test("an unknown note is a 404", async () => {
    await assert.rejects(() => api.get({ id: "nope" }), err => err.code === 404 && err.type === "NOTE_NOT_FOUND");
});
```

Also ask a running worker to check your plugin: the AppServer can call `worker.dev.validatePlugin`, see
section 10.

## 3. The plugin folder

```
plugins/notes/
├── logiks.json        required: name, dependencies, policies
├── routes.json        URLs and events
├── api.js             your functions
├── api/               your own helper files, required from api.js
├── forms/  pages/  reports/  dashboards/  components/  menus/  i18n/   screens and data for the front end
├── www/               static files (text files only)
└── dbschema/          schema_<build>.json, the tables of the plugin
```

Rules for the folder:

- The folder name is the **plugin id**. It becomes the global `NOTES` (upper case) and the service name `notes`.
- A folder is loaded only if it has a readable `logiks.json`. Otherwise the console says `Plugin not loaded ... missing config` or `... corrupt config`.
- Folders starting with a dot, and folders starting with `z_`, `x_`, `y_` or `temp_`, are **ignored**. Rename
  `notes` to `z_notes` to switch it off without deleting it.
- `node_modules` and `package.json` directly in `plugins/` belong to the worker. Do not put your code there.

## 4. `logiks.json`

```json
{
    "name": "notes",
    "version": "1.0",
    "description": "Simple notes",
    "dependencies": { "handlebars": "^4.7.8" },
    "policies": { "notes.view.access": "true" },
    "tasks": [ { "name": "cleanup", "handler": "notes.cleanup", "cron": "0 3 * * *" } ],
    "express": { "entry": "app.js" }
}
```

| Key | |
| --- | --- |
| `name`, `version`, `description`, ... | Information about the plugin. Your own keys are fine too |
| `dependencies` | npm packages the plugin needs, see below |
| `policies` | Access rules by name, sent to the AppServer when the worker registers. How they are judged is decided by the AppServer. Existing plugins use names like `<plugin>.<area>.access` with `"true"` or `"false"` |
| `tasks` | Scheduled tasks of the plugin, see section 8 |
| `express` | Makes the plugin an Express app, see section 9 |

Anything in `logiks.json` can be read by other code: `_call("notes.config", { paramId: "policies" })` returns that key.

**Dependencies.** With `ENABLE_PLUGINS_INSTALL_DEPS=true` the worker collects the `dependencies` of **all**
plugins at startup, writes them to `plugins/package.json` and runs `npm install` there (so the worker needs
network access at startup). Then `require("handlebars")` works in your plugin. Two things to know:

- All plugins share one `node_modules`. If two plugins ask for the same package with different versions, one
  wins and the other may break. `worker.dev.validatePlugin` warns about such conflicts.
- Packages the worker itself uses are always there without listing them: `lodash`, `axios`, `moment`, `moleculer`, `validatorjs` and `ioredis`.
- The key `core` is ignored.

## 5. `routes.json`

```json
{
    "enabled": true,
    "routes": {
        "/path/:name": {
            "method": "POST",
            "data": "NOTES.someFunction",
            "description": "Shown in documentation tools",
            "params": { "name": "string", "age": { "type": "number", "optional": true } },
            "meta": { "scope": ["notes:write"] },
            "cache": { "keys": ["name"], "ttl": 30 }
        }
    },
    "events": {
        "notes.cleared": { "data": "NOTES.onCleared" }
    }
}
```

| Key of a route | |
| --- | --- |
| path (the key) | Appears under `/api/services/<plugin><path>`. `:name` is a path parameter, it reaches your function in `params.name` |
| `method` | `GET` (default), `POST`, `PUT`, `PATCH`, `DELETE` |
| `data` | A text `"CONTROLLER.function"` runs `api.js` of the plugin with that id (`NOTES` is `plugins/notes/api.js`). Anything else (an object, a list) is **returned as it is**, handy for a stub or fixed answer |
| `params` | Checks done **before** your function runs, in the [Moleculer validator](https://moleculer.services/docs/0.14/validating.html) format. A request that fails is turned down with a 422. Not listed means anything goes |
| `meta` | Attached to the route for the AppServer, for example `scope` for access checks. The worker does not enforce it, the AppServer does |
| `cache` | Moleculer cache settings for the route |
| `description` | Free text |
| `format` | Kept in the file by existing plugins, the worker does not use it |

- `"enabled": false` switches all routes of the plugin off. If `routes.json` is missing the plugin simply has no routes.
- The controller in `data` can be **another plugin's**: `"PROFILE.test1"` works from any plugin, if that plugin is loaded.
- If `data` points at a function that does not exist, the route still answers, with the text `Controller Method X.y not found` as `results`, and the worker logs it. Check section 10 to catch this early.
- Every route is wrapped as `{ "status": "okay", "results": <what your function returned> }`.

**Events** let the cluster trigger your code. `"notes.cleared": { "data": "NOTES.onCleared" }` runs `onCleared`
whenever any service sends the event `notes.cleared`. The event's payload arrives as `params`. Send one from your code with
`BASEAPP.getBroker().emit("notes.cleared", { reason: "manual" })`.

## 6. `api.js`: your code

`api.js` exports an object of functions. Each one is called as:

```js
async function (params, ctx, config, path, rPath) { ... }
```

| Argument | |
| --- | --- |
| `params` | Body, query and path parameters merged into one object |
| `ctx` | The Moleculer context. `ctx.meta` carries what the AppServer attached to the request, for example the logged in user in `ctx.meta.user` (what is in it is decided by the AppServer's login code, print it once to see). `ctx.call(...)` calls another service. `ctx.nodeID` is the caller |
| `config`, `path`, `rPath` | The route's own entry from `routes.json` and its path. Rarely needed |

What you return is the answer, and it must be something that can be turned into JSON. To fail on purpose throw
`LogiksError`:

```js
throw new LogiksError("Note not found", 404, "NOTE_NOT_FOUND");     // message, HTTP status, short code
```

Any other thrown error becomes a 500.

**Every function you export is also published to the whole cluster** as the service action `notes.create`
(not as a web route unless `routes.json` says so). So:

- Keep helper functions **out of** `module.exports` (plain functions in the file, or files in `api/`). What you export is public to other plugins.
- Split a big plugin into files in `api/` and `require("./api/x.js")` them from `api.js`.

### Calling other plugins and the AppServer

| | Use it for |
| --- | --- |
| `PROFILE.test1(params)` | A function of another plugin **on this same worker**. A direct call, no `ctx`. Fails if that plugin is not loaded here |
| `await _call("profile.test1", params)` | A function of any plugin on **any worker**, through the cluster. Waits at most 5 seconds. On failure it logs and returns `null` instead of throwing |
| `await ctx.call("profile.test1", params)` | The same with full Moleculer behaviour: it throws on failure and passes the user along |
| `await _DB.db_selectQ("appdb", "notes_tbl", "*")` | Database and other helpers of the **AppServer**. Every helper the AppServer lists appears as a global (`_DB` is one). Ask the AppServer team which exist and what they do. Same for controllers, via `_controller(...)` |
| `await _helper("_DB.db_query", sql)` | The same call, spelled out |

**AppServer helpers only exist after the worker has registered with the AppServer.** Use them inside your
functions, never at the top of `api.js`, where they do not exist yet.

### Everything available in your code

`_` (lodash), `fs`, `path`, `axios`, `moment`, `LogiksError`, `LOGIKS_CONFIG` (the worker's `logiks.json` plus `ROOT_PATH`), the
loggers `log_info`, `log_warn`, `log_error`, `log_debug`, `COMMONS`, `PLUGINS`, `BASEAPP`, `LONGJOBS`, `TASKS`, `EVENTLOG`, and the
`<PLUGINID>` global of every loaded plugin. `_require("pkg")` loads an npm package the way the worker does, plain `require` works too.

Logging: use `log_info(...)` and friends, not `console.log`. They go to the worker's log and respect `PLUGIN_LOG_LEVEL`
(`error` by default, set it to `info` or `debug` while developing).

### Good habits

- Do not block the event loop. One slow loop stalls every plugin on the worker. Big work belongs in a long job (section 8).
- A worker is **many requests at once, and many workers at once**. Keep state in the database, not in variables, as the notes example did only to stay short.
- Never put secrets in `routes.json`, `logiks.json` or anything the front end can fetch (see section 7).
- Build SQL with the helper's conditions, not by gluing strings together. `worker.dev.analyseQueries` flags string-built SQL, `select *` and queries without `where`.

## 7. Screens and files for the front end

The front end asks the worker for the plugin's files through the `source` action every plugin gets
(`notes.source`, with the parameters `folder` and `file`, for example `folder=forms&file=main.json`). The AppServer
decides the URL it is reached at. The worker finds `plugins/<plugin>/<folder>/<file>` and returns it. The worker **does not interpret** forms,
pages, reports or dashboards, it only delivers them. Their JSON format belongs to the front end. **Copy a
working file from [plugins/docs/](../plugins/docs/) or [plugins/profile/](../plugins/profile/) and change it.**

| Folder | What | Example |
| --- | --- |
| `forms/` | Form definitions | `plugins/docs/forms/main.json` |
| `pages/` | Page layouts | `plugins/docs/pages/home.json` |
| `reports/` | Table reports | `plugins/docs/reports/main.json` |
| `dashboards/` | Dashboard cards | `plugins/profile/dashboards/main.json` |
| `components/` (some plugins use `component/`) | UI components, JSX | `plugins/docs/component/test1.jsx` |
| `menus/` | Menu entries | `plugins/docs/menus/docs.json` |
| `i18n/` | Translations | `plugins/docs/i18n/en.ling` |
| `www/` | Static text files, also at `.../www?folder=..&file=..` | `plugins/demo/www/index.html` |

`source` serves any folder of the plugin, so the folder names above are the ones the front end and existing plugins use. Only `menus` is special (it is also read when the worker registers).

How files are returned:

- A `.json` file comes back as parsed JSON. If a `.js` file with the **same name** sits next to it (`main.json` and `main.js`), its code is added to the answer as `script`, base64 encoded. That is how a form gets its own behaviour.
- A `.jsx` file is compiled to plain JavaScript on the fly and returned. The result is also **saved next to it as `.js`**, and when you edit the `.jsx`, the next request makes the `.js` again, so you do nothing by hand. Imports are stripped, so write components that use what the front end provides (React and so on) as globals, with `export default function Name() {}` like `components/test1.jsx`.
- Anything else comes back as text. Binary files (images) are not supported by `source` or `www`, put those in the worker's `assets/` folder.
- Path tricks (`..`, absolute paths, names starting with a dot) are refused.
- A missing file gives an **empty answer**. Send `silent=false` to get a 404 `INVALID_SOURCE_FILE` instead.

**JSX during development.** The saved `.js` is only a copy of the `.jsx`. A request for `x.js` is answered from the
saved copy, unless the `.jsx` was changed after it was made: then it is compiled again and the copy replaced. If the `.jsx`
cannot be compiled, the request fails with **422 `JSX_COMPILE_FAILED`** and the reason (file, line, what is wrong) in the message.
The last good `.js` stays on disk. A `.js` that
has **no** `.jsx` beside it is your own hand written file and is never touched. Do not commit the generated `.js` files
(and do not edit them, the next change to the `.jsx` overwrites them). `recache: true` inside the `params` of the request still
forces a new compile. A compiled component is also kept in the worker's memory until the `.jsx` changes, so repeated
requests cost nothing.

**Menus.** Each file in `menus/` is one menu entry (look at `plugins/docs/menus/docs.json`: `title`, `link`, `iconpath`, `privilege`,
`weight`, ...). Menus are sent to the AppServer when the worker registers, as `<plugin>-<file>`, so a changed menu needs a restart.
The folder must be called `menus`.

**Database schema.** `dbschema/schema_<build>.json` describes the plugin's tables. With `ENABLE_DBMIGRATION=true` the worker
reads the newest file after connecting and gives it to the AppServer's migrator, which creates or updates the tables.
An empty `{ "appdb": {}, "logdb": {} }` is the starting point. The format inside is the migrator's, copy it from an
existing plugin. The AppServer can list the tables with `worker.plugins.dbTables`.

## 8. Background work from a plugin

For anything slow or timed, do not use `setTimeout` and loops of your own, they die with the worker. Use the two
helpers, which save their state and continue after a restart. Both are registered **at the top of `api.js`**, which is loaded
before they start:

```js
// api.js (a sketch: loadIds, exportOne and removeOldNotes are your own functions)
LONGJOBS.register("notes.export", async (ctx) => {
    const ids = await loadIds(ctx.params.year);                 // must come out in the same order every time
    await ctx.each(ids, async (id) => { await exportOne(id); }, { batchSize: 100 });
}, { maxAttempts: 3, timeoutMs: 3600_000 });

TASKS.register("notes.cleanup", async (ctx) => { await removeOldNotes(); });

module.exports = {
    startExport: async function (params) {
        return LONGJOBS.start("notes.export", { year: params.year }, { title: "Export notes", key: "notes-export-" + params.year });
    }
};
```

and in `logiks.json`, so the schedule needs no code:

```json
"tasks": [ { "name": "cleanup", "handler": "notes.cleanup", "cron": "0 3 * * *", "tz": "Asia/Kolkata" } ]
```

(It appears as the task `notes:cleanup`.) Read the full guides before you use them:

- [Long jobs](Readme_longjobs.md): loops over many records, resume after a crash, retries, timeouts, pause.
- [Scheduled tasks](Readme_tasks.md): cron, every, once, time zones, retries, one worker only.
- Make the work **safe to repeat**: after a crash some items run again.
- Failures show up in `worker.node.healthCheck` and in `worker.events.list` without extra code.

## 9. Express plugins

If you already have an Express app, you can run it as a plugin with almost no change: export the app instead of calling
`listen()` and add `"express": { "entry": "app.js" }` to `logiks.json`. See [Readme_express.md](Readme_express.md) and the
working example in [examples/express_demo/](../examples/express_demo/). Limits: no file uploads (multipart), WebSockets or SSE.

## 10. Checking, debugging, editing live

| Want to | Do |
| --- | --- |
| See why a plugin did not load | Read the console at start. `Plugin not loaded X due to missing/corrupt config - logiks.json` and `api.js failed to load` are the usual ones |
| Check a plugin for mistakes | From the AppServer: `ctx.call("worker.dev.validatePlugin", { plugin: "notes" }, { nodeID })`. It finds bad JSON, JavaScript syntax errors, routes that point to missing functions, a missing Express entry and package version conflicts. `worker.dev.validateAll` does every plugin |
| Find risky SQL | `worker.dev.analyseQueries` |
| See what loaded | `worker.node.listPlugins` shows each plugin, its version, routes and any `problem` |
| Read the worker's log | `worker.dev.logs` (only when the worker runs under PM2) |
| See what went wrong over time | `worker.events.list` |
| Edit files without server access | `worker.files` (list, read, write, delete, revert), needs `ENABLE_FILE_EDIT=true`. Every change keeps a copy you can revert to |
| Copy, rename, delete a plugin | `worker.plugins`, also needs `ENABLE_FILE_EDIT=true`. A deleted plugin is moved to `temp/plugins/` and can be restored |
| Load changed server code without a restart | `worker.plugins.reload` with `{ plugin: "notes" }` (needs `ENABLE_FILE_EDIT=true`), or start the worker with `PLUGINS_WATCH=true` so that saving a file does it for you. See below |

All of these are for the AppServer only, and take `{ nodeID }` to pick one worker.

**What takes effect when**

| You change | Takes effect |
| --- | --- |
| `forms/`, `pages/`, `reports/`, `dashboards/`, `components/`, `i18n/`, `www/` | At the next request. The files are read each time |
| `api.js`, `api/`, `routes.json`, `logiks.json`, `menus/`, a new, renamed or switched off plugin | After a **reload** of that plugin (below), or after the worker restarts |
| New `dependencies` in `logiks.json` | After the worker **restarts**, as they are installed at startup |

**Reload instead of restart.** A reload takes the plugin's services away, reads its files again, starts them again and tells
the AppServer (so menus, policies and services are new there too). The worker and the other plugins keep running.

- By hand: `ctx.call("worker.plugins.reload", { plugin: "notes" }, { nodeID })`. It needs `ENABLE_FILE_EDIT=true`.
  `worker.files.putFile` tells you when it is needed: its answer has `reloadable: true` for such a file.
- Automatic: start the worker with `PLUGINS_WATCH=true` (not in production). Saving `api.js`, a file in `api/`, `routes.json`,
  `logiks.json` or a file in `menus/` reloads the plugin half a second later, also a new plugin folder. For an Express
  plugin a change in its `.js` files does too.
- Reloads of one plugin never overlap, a save and a request for a reload can come together.
- **It is for development.** What the old code started stays: a `setInterval` or an event listener made at the top of
  `api.js` is made again by the new copy and the old one keeps running. Variables in the old code start empty again, and a
  long job that is running keeps the old code until it ends. On a production worker, restart.

A plugin that is not loaded (no valid `logiks.json`, or the folder is named `z_...`) is taken away by a reload.

Without those, stop the worker (Ctrl+C) and start it again with `npm start`. On a server running under PM2 use
`npm run deploy`, or `pm2 reload ecosystem.config.js`.

## 11. Rules and traps

Check this list before you hand a plugin over.

- **Plugin id**: lowercase letters, digits and underscore, starting with a letter. A dash works as a folder name but makes `NOTES-X` a global you can only reach by `global["NOTES-X"]`.
- **Reserved names.** Do not name a plugin `worker` or `system` (they are cluster services), nor the same as a helper: `activity`, `baseapp`, `boostrap`, `commons`, `eventlog`, `expressbridge`, `jitcompiler`, `longjobs`, `plugins`, `tasks`. The plugin id becomes an upper case global and would replace the helper. Names of AppServer helpers (`_DB` and so on) are taken too.
- **The first part of the name** `z`, `x`, `y`, `temp` (before an underscore) means "off". `x_report` is not loaded, on purpose or by accident.
- **Export only what the cluster may call.** Every exported function of `api.js` is callable by every other plugin on every worker.
- **AppServer helpers (`_DB`, ...) are not there at load time.** Use them inside functions.
- **Never `await`, `return` or `Promise.resolve` an AppServer helper object itself** (`_DB`), only call its functions. The object answers to any name, also to `then`, so JavaScript waits for it for ever.
- **`_call` hides errors**: it returns `null` on failure. If you need to know why, use `ctx.call`.
- **Shared `node_modules`.** Pin versions the same way the other plugins do, run `validatePlugin` to see conflicts.
- **Do not leave `console.log(ctx)`** in production code, a context is large and holds the user's data.
- **No secrets in plugin files** the front end can fetch (`forms`, `pages`, `www`, `logiks.json` keys via `config`). Keep secrets in the worker's `.env`.
- **Generated `.js` next to `.jsx`**: do not commit them, and never edit them. They are made again from the `.jsx`.
- **A reload does not stop old timers.** `setInterval`/`setTimeout` and event listeners made when `api.js` loads are made again, restart the worker to be sure.
- **State in variables is per worker process**, lost on restart and not shared between workers. Use the database.

## 12. When something is wrong

| You see | Likely cause |
| --- | --- |
| `Plugin not loaded X due to missing config` | No `logiks.json` in the folder, or the folder starts with `z_`, `x_`, `y_`, `temp_` |
| `... due to corrupt config` | `logiks.json` is not valid JSON. Validate it |
| The plugin shows `api.js failed to load` in `listPlugins` | A syntax or `require` error in `api.js`. The error is in the worker log. Missing package: add it to `dependencies` and check `ENABLE_PLUGINS_INSTALL_DEPS=true` |
| Route answers `Controller Method X.y not found` | The text in `data` does not match: wrong plugin id, wrong function name, or the function is not exported. The id before the dot is the upper case folder name |
| 404 from the AppServer on a new route | The plugin was not reloaded or the worker restarted, or the plugin is not loaded on that worker |
| 422 before your function runs | The request failed the `params` check of the route |
| Empty answer (or `INVALID_SOURCE_FILE` with `silent=false`) from `source` | `folder` or `file` is wrong, or the path is hidden or goes outside the plugin. Names are case sensitive |
| `JSX_COMPILE_FAILED` (422) when a component is asked for | The `.jsx` has a syntax error, the message says where. The last good `.js` stays on disk, and the next request after you fix the file works again |
| An edited component looks unchanged | Check that you saved the `.jsx` (not the generated `.js`) and that the system clock of the server is right, see section 7. `recache: true` forces a new compile |
| `_call` gives `null` | The other service is not reachable (wrong name, plugin not loaded anywhere, 5 second timeout). See the worker log |
| `_DB is not defined` | You used an AppServer helper before the worker registered, or the AppServer does not offer it |
| Job or task never runs | The handler was not registered in `api.js`, or has a different name. `worker.node.healthCheck` lists missing handlers |
| Dependency installed but `require` fails | The worker was not restarted after you added it, or `ENABLE_PLUGINS_INSTALL_DEPS` is not `true` |

## 13. Checklist for a new plugin

1. Folder `plugins/<id>/` with a valid `logiks.json` (`name`, `dependencies`, `policies`).
2. `routes.json`: each route has `method`, `data`, and `params` for what you need to trust.
3. `api.js`: exports only what you want public, throws `LogiksError` for expected failures.
4. Unit tests for the functions of `api.js`.
5. Screens and menus copied from a working plugin and edited.
6. Long work done as a long job, timed work as a task, both safe to repeat.
7. `worker.dev.validatePlugin` shows no errors, `analyseQueries` shows nothing you did not intend.
8. Restart the worker (not only a reload), call each route once through the AppServer.
