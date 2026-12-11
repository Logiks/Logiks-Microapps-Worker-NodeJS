//Plugin management on this worker : details, db tables, copy, rename, delete and bring back
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.plugins.copy", { plugin: "profile", to: "profile2" }, { nodeID })
//
//Editing the files of a plugin is done by worker.files, validation by worker.dev.
//Changing plugins needs ENABLE_FILE_EDIT=true.
//
//A plugin is read when the worker starts, so a copied, renamed or deleted plugin takes effect after the
//worker restarts. A deleted plugin is not erased, it is moved to temp/plugins/ and can be restored.

"use strict";

const fs = require("fs");
const path = require("path");

const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const COPY_SKIPS = ["node_modules"];

module.exports = {
    name: "worker.plugins",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); },
            reload: function () { assertEditable(); },
            copy: function () { assertEditable(); },
            move: function () { assertEditable(); },
            delete: function () { assertEditable(); },
            restore: function () { assertEditable(); }
        }
    },

    actions: {
        info: {
            description: "logiks.json of a plugin and what it contains",
            params: { plugin: "string" },
            handler(ctx) {
                const dir = pluginDir(ctx.params.plugin);

                return {
                    plugin: ctx.params.plugin,
                    loaded: PLUGINS.listPlugins().includes(ctx.params.plugin),
                    config: readJSON(path.join(dir, "logiks.json")) || null,
                    folders: fs.readdirSync(dir, { withFileTypes: true })
                        .filter(e => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith("."))
                        .map(e => e.name)
                };
            }
        },

        dbTables: {
            description: "Tables a plugin keeps in each database, from its newest dbschema file",
            params: { plugin: "string" },
            handler(ctx) {
                const dbschema = path.join(pluginDir(ctx.params.plugin), "dbschema");
                const newest = newestSchemaFile(dbschema);

                if (!newest) return { file: null, tables: [] };

                const schema = readJSON(path.join(dbschema, newest)) || {};
                const tables = Object.entries(schema).flatMap(([db, tableList]) =>
                    Object.entries(tableList || {}).map(([table, definition]) => ({ db, table, definition }))
                );

                return { file: newest, tables };
            }
        },

        reload: {
            description: "Loads a plugin again without restarting the worker: api.js, routes.json, logiks.json, menus. For development",
            params: { plugin: "string" },
            async handler(ctx) {
                //the folder may be gone or switched off (z_<name>), then the plugin is taken away
                return await PLUGINS.reloadPlugin(this.broker, ctx.params.plugin);
            }
        },

        copy: {
            description: "Copy a plugin under a new name",
            params: { plugin: "string", to: "string" },
            handler(ctx) {
                const source = pluginDir(ctx.params.plugin);
                const target = newPluginPath(ctx.params.to);

                fs.cpSync(source, target, {
                    recursive: true,
                    filter: file => !COPY_SKIPS.includes(path.basename(file))
                });

                return changed(ctx, "COPIED", ctx.params.plugin, ctx.params.to);
            }
        },

        move: {
            description: "Rename a plugin. Naming it z_<name> switches it off, as such folders are not loaded",
            params: { plugin: "string", to: "string" },
            handler(ctx) {
                const source = pluginDir(ctx.params.plugin);
                const target = newPluginPath(ctx.params.to);

                fs.renameSync(source, target);

                return changed(ctx, "MOVED", ctx.params.plugin, ctx.params.to);
            }
        },

        delete: {
            description: "Delete a plugin, it can be brought back using restore",
            params: { plugin: "string" },
            handler(ctx) {
                const source = pluginDir(ctx.params.plugin);
                const trashed = `${ctx.params.plugin}-${Date.now()}`;

                fs.mkdirSync(trashPath(), { recursive: true });
                fs.renameSync(source, path.join(trashPath(), trashed));

                return { ...changed(ctx, "DELETED", ctx.params.plugin, ""), deleted: trashed };
            }
        },

        listDeleted: {
            description: "Plugins which were deleted and can be restored",
            handler() {
                if (!fs.existsSync(trashPath())) return { plugins: [] };

                const plugins = fs.readdirSync(trashPath(), { withFileTypes: true })
                    .filter(e => e.isDirectory())
                    .map(e => ({
                        deleted: e.name,
                        plugin: e.name.replace(/-\d+$/, ""),
                        date: new Date(Number(e.name.match(/-(\d+)$/)?.[1])).toISOString()
                    }));

                return { plugins };
            }
        },

        restore: {
            description: "Bring back a deleted plugin, under its old name or a new one",
            params: { deleted: "string", to: { type: "string", optional: true } },
            handler(ctx) {
                const source = path.join(trashPath(), path.basename(ctx.params.deleted));
                if (!fs.existsSync(source)) {
                    throw new LogiksError("Deleted plugin not found", 404, "DELETED_PLUGIN_NOT_FOUND");
                }

                const name = ctx.params.to || ctx.params.deleted.replace(/-\d+$/, "");
                fs.renameSync(source, newPluginPath(name));

                return changed(ctx, "RESTORED", ctx.params.deleted, name);
            }
        }
    }
};

//-------------------------
// Paths and checks
//-------------------------

function pluginsPath() {
    return path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins");
}

function trashPath() {
    return path.join(LOGIKS_CONFIG.ROOT_PATH, "temp", "plugins");
}

function assertName(name) {
    if (typeof name !== "string" || !PLUGIN_NAME.test(name) || name === "node_modules") {
        throw new LogiksError("Invalid plugin name", 400, "INVALID_PLUGIN_NAME", { plugin: name });
    }
}

//Folder of an existing plugin. The name is checked, so it cannot point outside plugins/
function pluginDir(name) {
    assertName(name);

    const dir = path.join(pluginsPath(), name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new LogiksError("Plugin not found", 404, "PLUGIN_NOT_FOUND", { plugin: name });
    }
    return dir;
}

//Folder for a plugin which does not exist yet
function newPluginPath(name) {
    assertName(name);

    const dir = path.join(pluginsPath(), name);
    if (fs.existsSync(dir)) {
        throw new LogiksError("A plugin with this name already exists", 409, "PLUGIN_EXISTS", { plugin: name });
    }
    return dir;
}

function assertEditable() {
    if (process.env.ENABLE_FILE_EDIT !== "true") {
        throw new LogiksError("File editing is disabled on this worker", 403, "FILE_EDIT_DISABLED");
    }
}

//-------------------------
// Small helpers
//-------------------------

function readJSON(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
        return undefined;
    }
}

//Same rule the migration uses: the most recently changed schema_*.json
function newestSchemaFile(dbschema) {
    if (!fs.existsSync(dbschema)) return null;

    const files = fs.readdirSync(dbschema)
        .filter(name => name.startsWith("schema_") && name.endsWith(".json"))
        .sort((a, b) => fs.statSync(path.join(dbschema, b)).mtimeMs - fs.statSync(path.join(dbschema, a)).mtimeMs);

    return files[0] || null;
}

function changed(ctx, what, plugin, to) {
    console.log(`PLUGIN_${what}`, plugin, to, "by", ctx.meta.user?.userId || "unknown");

    return { status: "success", plugin, to, restartRequired: true };
}
