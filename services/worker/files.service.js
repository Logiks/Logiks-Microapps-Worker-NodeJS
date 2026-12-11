//File Controls for accessing and updating files in this worker
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.files.getFile", { plugin: "profile", file: "forms/main.json" }, { nodeID })
//
//area : "plugins" (default, needs "plugin"), "assets" or "www"
//Before a file is changed or deleted a copy is kept in temp/files/, which can be listed and reverted.
//Changing files needs ENABLE_FILE_EDIT=true

"use strict";

const fs = require("fs");
const path = require("path");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_VERSIONS = 20;

//These are read only when the worker starts
const NEEDS_RESTART = /^(api\.js$|api\/|routes\.json$|logiks\.json$|menus\/)/;

const AREA_PARAMS = {
    area: { type: "enum", values: ["plugins", "assets", "www"], optional: true },
    plugin: { type: "string", optional: true }
};
const FILE_PARAMS = { ...AREA_PARAMS, file: "string" };
const ENCODING = { type: "enum", values: ["utf8", "base64"], optional: true };

module.exports = {
    name: "worker.files",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); },
            putFile: function () { assertEditable(); },
            deleteFile: function () { assertEditable(); },
            revertFile: function () { assertEditable(); }
        }
    },

    actions: {
        listFiles: {
            description: "Files of a plugin, assets or www as a tree",
            params: AREA_PARAMS,
            handler(ctx) {
                return { files: tree(areaPath(ctx.params)) };
            }
        },

        getFile: {
            description: "Content of a file, use base64 for images and other binary files",
            params: { ...FILE_PARAMS, encoding: ENCODING },
            handler(ctx) {
                const item = locate(ctx.params);
                assertFile(item);

                if (fs.statSync(item.target).size > MAX_FILE_BYTES) {
                    throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");
                }
                const encoding = ctx.params.encoding || "utf8";

                return { file: item.file, encoding, content: fs.readFileSync(item.target, encoding) };
            }
        },

        putFile: {
            description: "Add a new file or replace an existing one",
            params: { ...FILE_PARAMS, content: "string", encoding: ENCODING },
            handler(ctx) {
                const item = locate(ctx.params);
                const content = Buffer.from(ctx.params.content, ctx.params.encoding || "utf8");

                if (content.length > MAX_FILE_BYTES) {
                    throw new LogiksError("File is too large", 413, "FILE_TOO_LARGE");
                }
                if (fs.existsSync(item.target)) assertFile(item);

                const backup = saveVersion(item);
                writeFile(item.target, content);

                return changed(ctx, "SAVED", item, backup);
            }
        },

        deleteFile: {
            description: "Delete a file, it can be brought back using revertFile",
            params: FILE_PARAMS,
            handler(ctx) {
                const item = locate(ctx.params);
                assertFile(item);

                const backup = saveVersion(item);
                fs.unlinkSync(item.target);

                return changed(ctx, "DELETED", item, backup);
            }
        },

        getVers: {
            description: "Older versions of a file, newest first",
            params: FILE_PARAMS,
            handler(ctx) {
                const item = locate(ctx.params);

                const versions = listVersions(item).map(version => ({
                    version,
                    date: new Date(Number(version)).toISOString(),
                    size: fs.statSync(path.join(item.backups, version)).size
                }));

                return { file: item.file, versions };
            }
        },

        revertFile: {
            description: "Restore an older version of a file",
            params: { ...FILE_PARAMS, version: "string" },
            handler(ctx) {
                const item = locate(ctx.params);

                if (!listVersions(item).includes(ctx.params.version)) {
                    throw new LogiksError("Version not found", 404, "VERSION_NOT_FOUND");
                }
                //read first, as saving the current file may remove the oldest version
                const content = fs.readFileSync(path.join(item.backups, ctx.params.version));
                const backup = saveVersion(item); //so that a revert can also be reverted
                writeFile(item.target, content);

                return changed(ctx, "REVERTED", item, backup);
            }
        }
    }
};

//-------------------------
// Paths
//-------------------------

function areaPath({ area = "plugins", plugin }) {
    if (area !== "plugins") return path.join(LOGIKS_CONFIG.ROOT_PATH, area);

    if (!PLUGINS.listPluginFolders().includes(plugin)) {
        throw new LogiksError("Plugin not found", 404, "PLUGIN_NOT_FOUND", { plugin });
    }
    return path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", plugin);
}

//Full path of the requested file, and of the folder holding its older versions
function locate(params) {
    const base = areaPath(params);
    const target = COMMONS.resolveWithin(base, "", params.file);

    if (!target || params.file.split(/[\/\\]/).includes("node_modules") || hasLink(base, target)) {
        throw new LogiksError("Invalid file path", 400, "INVALID_PATH", { file: params.file });
    }
    const file = path.relative(base, target).split(path.sep).join("/");
    const area = params.area || "plugins";
    const owner = area === "plugins" ? params.plugin : "";

    return {
        area,
        owner,
        file,
        target,
        backups: path.join(LOGIKS_CONFIG.ROOT_PATH, "temp", "files", area, owner, file)
    };
}

//A symbolic link could point anywhere on the server
function hasLink(base, target) {
    let current = base;

    return path.relative(base, target).split(path.sep).some(part => {
        current = path.join(current, part);
        try {
            return fs.lstatSync(current).isSymbolicLink();
        } catch (e) {
            return false; //does not exist yet
        }
    });
}

function assertFile(item) {
    if (!fs.existsSync(item.target) || !fs.statSync(item.target).isFile()) {
        throw new LogiksError("File not found", 404, "FILE_NOT_FOUND", { file: item.file });
    }
}

function assertEditable() {
    if (process.env.ENABLE_FILE_EDIT !== "true") {
        throw new LogiksError("File editing is disabled on this worker", 403, "FILE_EDIT_DISABLED");
    }
}

//-------------------------
// Files and versions
//-------------------------

//Hidden files, node_modules and symbolic links are not listed
function tree(dir, parent = "") {
    if (!fs.existsSync(dir)) return [];

    return fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => !e.name.startsWith(".") && e.name !== "node_modules" && (e.isFile() || e.isDirectory()))
        .sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name))
        .map(e => {
            const full = path.join(dir, e.name);
            const node = { name: e.name, path: parent ? `${parent}/${e.name}` : e.name };

            if (e.isDirectory()) {
                return { ...node, type: "folder", children: tree(full, node.path) };
            }
            const { size, mtime } = fs.statSync(full);
            return { ...node, type: "file", size, modified: mtime.toISOString() };
        });
}

function writeFile(target, content) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
}

//Version names are the time they were saved
function listVersions(item) {
    if (!fs.existsSync(item.backups)) return [];

    return fs.readdirSync(item.backups, { withFileTypes: true })
        .filter(e => e.isFile() && /^\d+$/.test(e.name))
        .map(e => e.name)
        .sort((a, b) => b - a);
}

//Copies the current file, if any, and returns the version name
function saveVersion(item) {
    if (!fs.existsSync(item.target)) return null;

    //never earlier than the newest one, even for two changes in the same millisecond
    const version = String(Math.max(Date.now(), Number(listVersions(item)[0] || 0) + 1));

    fs.mkdirSync(item.backups, { recursive: true });
    fs.copyFileSync(item.target, path.join(item.backups, version));

    listVersions(item).slice(MAX_VERSIONS)
        .forEach(old => fs.unlinkSync(path.join(item.backups, old)));

    return version;
}

function changed(ctx, what, item, backup) {
    console.log(`FILE_${what}`, item.area, item.target, "by", ctx.meta.user?.userId || "unknown");

    return {
        status: "success",
        file: item.file,
        backup,
        restartRequired: item.area === "plugins" && NEEDS_RESTART.test(item.file),
        //the same change can be applied without a restart: worker.plugins.reload (new npm dependencies still need one)
        reloadable: item.area === "plugins" && NEEDS_RESTART.test(item.file) && !!item.owner
    };
}
