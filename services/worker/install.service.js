//Installing, updating and moving plugins on this worker
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.install.fromRepo", { url: "https://github.com/acme/billing-plugin" }, { nodeID })
//
//How a package is fetched, checked, installed and rolled back is described in lib/plugininstall.js.
//Needs ENABLE_PLUGIN_INSTALL=true and ENABLE_FILE_EDIT=true, because a package runs code.
//
//  fromRepo / fromUrl / fromArchive    install a plugin (or replace one with replace: true)
//  rollback                            put back the version which the last install or update replaced
//  installs                            where each plugin came from, and when
//  pack                                a plugin as tar.gz, to install it on another worker
//  gitCheck / gitUpdate / gitRollback  update a plugin which is a git repository

"use strict";

const fs = require("fs");
const path = require("path");

const INSTALL = require("../../lib/plugininstall");
const GITOPS = require("../../lib/gitops");

const user = ctx => ctx.meta.user?.userId || ctx.meta.user?.username || "unknown";

//A plugin folder which is a git repository of its own
function repoDir(name) {
    INSTALL.assertName(name);
    const dir = path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", name);
    if (!fs.existsSync(dir)) throw new LogiksError("Plugin not found", 404, "PLUGIN_NOT_FOUND", { plugin: name });
    if (!GITOPS.isRepo(dir)) throw new LogiksError("This plugin is not a git repository, it cannot be updated this way", 409, "NOT_A_REPO", { plugin: name });
    return dir;
}

//git errors are reported like the rest of the worker reports its errors
function wrap(fn) {
    return async function (ctx) {
        try {
            return await fn.call(this, ctx);
        } catch (err) {
            if (err.name === "GitError") throw new LogiksError(err.message, err.code, err.type, err.data);
            throw err;
        }
    };
}

function done(what, plugin, extra = {}) {
    console.log(`PLUGIN_${what}`, plugin);
    return { status: "success", plugin, ...extra };
}

module.exports = {
    name: "worker.install",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        fromRepo: {
            description: "Install a plugin from a git repository (https)",
            params: {
                url: "string",
                ref: { type: "string", optional: true },
                name: { type: "string", optional: true },
                replace: { type: "boolean", optional: true }
            },
            handler: wrap(async function (ctx) {
                const { url, ref, name, replace } = ctx.params;
                const result = await INSTALL.install(this.broker, { source: { type: "repo", url, ref }, name, replace, by: user(ctx) });
                return done("INSTALLED", result.plugin, result);
            })
        },

        fromUrl: {
            description: "Install a plugin from a zip or tar.gz file at an https URL",
            params: {
                url: "string",
                name: { type: "string", optional: true },
                replace: { type: "boolean", optional: true }
            },
            handler: wrap(async function (ctx) {
                const { url, name, replace } = ctx.params;
                const result = await INSTALL.install(this.broker, { source: { type: "url", url }, name, replace, by: user(ctx) });
                return done("INSTALLED", result.plugin, result);
            })
        },

        fromArchive: {
            description: "Install a plugin from a zip or tar.gz file sent as base64 (an upload, or another worker)",
            params: {
                content: "string",
                filename: { type: "string", optional: true },
                from: { type: "string", optional: true },
                name: { type: "string", optional: true },
                replace: { type: "boolean", optional: true }
            },
            handler: wrap(async function (ctx) {
                const { content, filename, from, name, replace } = ctx.params;
                const buffer = Buffer.from(content, "base64");
                const result = await INSTALL.install(this.broker, { source: { type: "archive", buffer, filename: filename && path.basename(filename), from }, name, replace, by: user(ctx) });
                return done("INSTALLED", result.plugin, result);
            })
        },

        rollback: {
            description: "Put back the version which the last install or update of a plugin replaced",
            params: { plugin: "string" },
            handler: wrap(async function (ctx) {
                const result = await INSTALL.restoreLast(this.broker, ctx.params.plugin, user(ctx));
                return done("ROLLED_BACK", ctx.params.plugin, result);
            })
        },

        installs: {
            description: "Where plugins came from: source, version, time, and the backup each install made",
            handler() {
                return { installs: INSTALL.listRecords() };
            }
        },

        pack: {
            description: "A plugin as tar.gz (base64), without node_modules and .git. From plugins/ or from the deleted ones",
            params: {
                plugin: { type: "string", optional: true },
                source: { type: "enum", values: ["plugins", "trash"], optional: true },
                deleted: { type: "string", optional: true }
            },
            handler: wrap(async function (ctx) {
                return await INSTALL.pack(ctx.params.plugin, ctx.params.source, ctx.params.deleted);
            })
        },

        gitCheck: {
            description: "Fetch from the remote and say how far behind each plugin repository is. One plugin, or all",
            params: { plugin: { type: "string", optional: true } },
            handler: wrap(async function (ctx) {
                const names = ctx.params.plugin ? [ctx.params.plugin] : PLUGINS.listPluginFolders().filter(n => {
                    return GITOPS.isRepo(path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", n));
                });

                //one plugin failing (no network, no upstream) does not stop the rest
                const plugins = [];
                for (const plugin of names) {
                    try {
                        plugins.push({ plugin, ...(await GITOPS.check(repoDir(plugin))) });
                    } catch (err) {
                        plugins.push({ plugin, error: err.message, type: err.type });
                    }
                }
                return { plugins };
            })
        },

        gitUpdate: {
            description: "Fast-forward a plugin repository, install what the new version needs, and load it. If anything fails the plugin goes back to its old commit",
            params: { plugin: "string" },
            handler: wrap(async function (ctx) {
                INSTALL.assertEnabled();
                const plugin = ctx.params.plugin;
                const dir = repoDir(plugin);

                try {
                    const result = await GITOPS.update(dir, async () => {
                        await INSTALL.activate(this.broker, plugin, INSTALL.readConfig(dir));
                    });

                    if (result.updated) {
                        const config = INSTALL.readConfig(dir);
                        const entry = { at: new Date().toISOString(), by: user(ctx), version: config.version || null, commit: result.to, source: { type: "git", from: result.from }, backup: null };
                        const record = INSTALL.readRecord(plugin);
                        INSTALL.writeRecord(plugin, { name: plugin, current: entry, history: [entry, ...(record?.history || [])].slice(0, INSTALL.KEEP_HISTORY) });
                    }
                    return done("GIT_UPDATED", plugin, result);
                } catch (err) {
                    //the files are back at the old commit, the loaded plugin has to match them
                    if (err.rolledBack) await PLUGINS.reloadPlugin(this.broker, plugin).catch(() => {});
                    throw err;
                }
            })
        },

        gitRollback: {
            description: "Put a plugin repository back to a commit and load it",
            params: { plugin: "string", commit: "string" },
            handler: wrap(async function (ctx) {
                INSTALL.assertEnabled();
                const dir = repoDir(ctx.params.plugin);

                const state = await GITOPS.rollback(dir, ctx.params.commit);
                const loaded = await INSTALL.activate(this.broker, ctx.params.plugin, INSTALL.readConfig(dir));

                return done("GIT_ROLLED_BACK", ctx.params.plugin, { commit: state.commit, steps: loaded });
            })
        }
    }
};
