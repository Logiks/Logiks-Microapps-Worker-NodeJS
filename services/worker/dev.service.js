//Development Support Utilities : plugin validation, query analysis and runtime logs
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.dev.validatePlugin", { plugin: "profile", rules: [] }, { nodeID })
//
//Rules sent by the AppServer (level is "error" or "warning", default "warning"):
//  { type: "file",    target: "routes.json" }          file must exist
//  { type: "folder",  target: "forms" }                folder must have files
//  { type: "config",  target: "policies" }             key must be set in logiks.json
//  { type: "pattern", target: "api", pattern: "eval\\(" }  regex must not appear (target is optional)
//Every rule also accepts a "message" to show when it fails.

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Module = require("module");
const util = require("util");

const LOG_READ_BYTES = 200 * 1024;
const SQL_TEXT = /\b(SELECT\s.+\sFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b/i;

module.exports = {
    name: "worker.dev",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        validatePlugin: {
            description: "Validates a given plugin",
            params: {
                plugin: "string",
                rules: { type: "array", optional: true }
            },
            handler(ctx) {
                assertPlugin(ctx.params.plugin);
                return validate(ctx.params.plugin, ctx.params.rules);
            }
        },

        validateAll: {
            description: "Validates all plugins on this worker",
            params: {
                rules: { type: "array", optional: true }
            },
            handler(ctx) {
                const results = pluginFolders().map(plugin => validate(plugin, ctx.params.rules));
                return {
                    status: results.some(r => r.status === "fail") ? "fail" : "pass",
                    plugins: results
                };
            }
        },

        analyseQueries: {
            description: "Finds risky or heavy queries in one or all plugins",
            params: {
                plugin: { type: "string", optional: true }
            },
            handler(ctx) {
                if (ctx.params.plugin) assertPlugin(ctx.params.plugin);
                const plugins = ctx.params.plugin ? [ctx.params.plugin] : pluginFolders();
                const queries = plugins.flatMap(findQueries);

                return {
                    total: queries.length,
                    flagged: queries.filter(q => q.issues.length > 0)
                };
            }
        },

        logs: {
            description: "Recent lines from the PM2 log files of this worker",
            params: {
                limit: { type: "number", optional: true, convert: true, integer: true, positive: true },
                search: { type: "string", optional: true }
            },
            async handler(ctx) {
                //PM2 tells each process where its log files are
                const files = { out: process.env.pm_out_log_path, error: process.env.pm_err_log_path };

                if (!files.out && !files.error) {
                    return { available: false, message: "Worker is not running under PM2", out: [], error: [] };
                }

                const search = (ctx.params.search || "").toLowerCase();
                const latest = async file => (await tailLines(file))
                    .filter(line => line.toLowerCase().includes(search))
                    .slice(-(ctx.params.limit || 200));

                return { available: true, out: await latest(files.out), error: await latest(files.error) };
            }
        }
    }
};

//-------------------------
// Plugin files
//-------------------------

//Read from disk, so that plugins which failed to load are also checked
function pluginFolders() {
    return fs.readdirSync(path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins"), { withFileTypes: true })
        .filter(e => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith("."))
        .filter(e => !["z", "x", "y", "temp"].includes(e.name.split("_")[0]))
        .map(e => e.name);
}

function assertPlugin(plugin) {
    if (!pluginFolders().includes(plugin)) {
        throw new LogiksError("Plugin not found", 404, "PLUGIN_NOT_FOUND", { plugin });
    }
}

function pluginPath(plugin, file = "") {
    return path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", plugin, file);
}

//All files of a plugin, as paths relative to the plugin folder
function pluginFiles(plugin, folder = "") {
    return fs.readdirSync(pluginPath(plugin, folder), { withFileTypes: true })
        .filter(e => e.name !== "node_modules" && !e.name.startsWith("."))
        .flatMap(e => {
            const file = folder ? `${folder}/${e.name}` : e.name;
            return e.isDirectory() ? pluginFiles(plugin, file) : [file];
        });
}

function readText(plugin, file) {
    return fs.readFileSync(pluginPath(plugin, file), "utf8");
}

//Returns undefined if the file is missing or not valid JSON
function readJSON(plugin, file) {
    try {
        return JSON.parse(readText(plugin, file));
    } catch (e) {
        return undefined;
    }
}

function isServerCode(file) {
    return file === "api.js" || (file.startsWith("api/") && file.endsWith(".js"));
}

//-------------------------
// Validation
//-------------------------

function validate(plugin, rules = []) {
    const issues = [];
    const add = (level, file, message) => issues.push({ level, file, message });
    const files = pluginFiles(plugin);
    const config = readJSON(plugin, "logiks.json");

    if (!files.includes("logiks.json")) add("error", "logiks.json", "logiks.json is missing");
    if (!PLUGINS.listPlugins().includes(plugin)) add("warning", "", "Plugin is not loaded on this worker");

    checkSyntax(plugin, files, add);
    checkRoutes(plugin, files, add);
    checkExpress(files, config, add);
    checkDependencies(plugin, config, add);
    rules.forEach(rule => checkRule(rule, plugin, files, config, add));

    const errors = issues.filter(i => i.level === "error").length;

    return {
        pluginid: plugin,
        status: errors > 0 ? "fail" : "pass",
        message: `${errors} errors, ${issues.length - errors} warnings`,
        results: issues
    };
}

//Checks JSON and server side JS without running anything
function checkSyntax(plugin, files, add) {
    files.forEach(file => {
        try {
            if (file.endsWith(".json")) JSON.parse(readText(plugin, file));
            else if (isServerCode(file)) new vm.Script(Module.wrap(readText(plugin, file)));
        } catch (e) {
            add("error", file, e.message);
        }
    });
}

//Every route should point to a method which exists
function checkRoutes(plugin, files, add) {
    const config = readJSON(plugin, "routes.json");
    if (!config || config.enabled === false) return;

    _.each(config.routes, (route, routePath) => {
        if (typeof route.data !== "string") return; //static data

        const [controller, method] = route.data.split(".");
        if (typeof PLUGINS.getController(controller)?.[method] !== "function") {
            add("error", "routes.json", `Route ${routePath} points to missing method ${route.data}`);
        }
    });
}

function checkExpress(files, config, add) {
    if (!config?.express) return;

    const entry = config.express.entry || "app.js";
    if (!files.includes(entry)) add("error", entry, "Express entry file is missing");
}

//All plugins share one node_modules, so versions must agree
function checkDependencies(plugin, config, add) {
    pluginFolders().filter(other => other !== plugin).forEach(other => {
        const otherDeps = readJSON(other, "logiks.json")?.dependencies || {};

        _.each(config?.dependencies, (version, name) => {
            if (name !== "core" && otherDeps[name] && otherDeps[name] !== version) {
                add("warning", "logiks.json", `${name}@${version} conflicts with ${name}@${otherDeps[name]} in ${other}`);
            }
        });
    });
}

function checkRule(rule, plugin, files, config, add) {
    const fail = (file, message) => add(rule.level || "warning", file, rule.message || message);

    switch (rule.type) {
        case "file":
            if (!files.includes(rule.target)) fail(rule.target, "Required file is missing");
            break;
        case "folder":
            if (!files.some(f => f.startsWith(`${rule.target}/`))) fail(rule.target, "Required folder is empty or missing");
            break;
        case "config":
            if (_.isEmpty(_.get(config, rule.target))) fail("logiks.json", `${rule.target} is not set`);
            break;
        case "pattern": {
            let regex;
            try {
                regex = new RegExp(rule.pattern, "i");
            } catch (e) {
                return add("warning", "", `Invalid pattern in rule: ${rule.pattern}`);
            }
            files
                .filter(f => /\.(js|jsx|json|html|sql)$/.test(f))
                .filter(f => !rule.target || f.startsWith(rule.target))
                .filter(f => regex.test(readText(plugin, f)))
                .forEach(f => fail(f, `Matches forbidden pattern ${rule.pattern}`));
            break;
        }
        default:
            add("warning", "", `Unknown rule type: ${rule.type}`);
    }
}

//-------------------------
// Query analysis
//-------------------------

function findQueries(plugin) {
    return pluginFiles(plugin).flatMap(file => {
        if (file.startsWith("dbschema/")) return [];
        if (file.endsWith(".json")) return jsonQueries(readJSON(plugin, file), plugin, file);
        if (isServerCode(file)) return codeQueries(readText(plugin, file), plugin, file);
        return [];
    });
}

//Walks a form/report definition looking for { "type": "sql", "table": ... } blocks
function jsonQueries(node, plugin, file, at = "") {
    if (!node || typeof node !== "object") return [];

    const found = Object.entries(node)
        .flatMap(([key, child]) => jsonQueries(child, plugin, file, at ? `${at}.${key}` : key));

    if (node.type === "sql" && node.table) {
        found.push({ plugin, file, at, table: node.table, issues: queryIssues(node) });
    }
    return found;
}

function queryIssues(query) {
    const issues = [];
    const columns = query.cols || query.columns;
    const where = query.where;
    const whereText = JSON.stringify(where || "");

    if (columns === "*") issues.push("Selects all columns");
    if (_.isEmpty(where) && !query.limit) issues.push("No where and no limit, reads the whole table");
    if (String(query.table).includes(",") && _.isEmpty(where)) issues.push("Joins tables without a where condition");
    if (typeof where === "string" || Object.values(where || {}).includes("RAW")) issues.push("Uses raw SQL in where");
    if (typeof where === "string" && /#\w+#/.test(whereText)) issues.push("Puts a request value inside raw SQL");

    return issues;
}

//SQL written directly in code, one line at a time
function codeQueries(code, plugin, file) {
    return code.split("\n").flatMap((line, i) => {
        const text = line.trim();
        if (text.startsWith("//") || text.startsWith("*") || !SQL_TEXT.test(text)) return [];

        const issues = [];
        if (/\$\{|["']\s*\+/.test(text)) issues.push("SQL built from variables, injection risk");
        if (/SELECT\s+\*/i.test(text)) issues.push("Selects all columns");
        if (/\b(UPDATE|DELETE)\b/i.test(text) && !/\bWHERE\b/i.test(text)) issues.push("Update or delete without where");

        return [{ plugin, file, at: `line ${i + 1}`, query: text.slice(0, 200), issues }];
    });
}

//-------------------------
// Runtime logs
//-------------------------

//Reads only the end of the file, so large log files cost the same as small ones
async function tailLines(file) {
    let handle;
    try {
        handle = await fs.promises.open(file, "r");

        const { size } = await handle.stat();
        const start = Math.max(0, size - LOG_READ_BYTES);
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);

        let text = util.stripVTControlCharacters(buffer.toString("utf8", 0, bytesRead));

        const token = process.env.CLUSTER_TOKEN;
        if (token) text = text.split(token).join("***");

        const lines = text.split("\n");
        if (start > 0) lines.shift(); //first line is cut in the middle

        return lines.filter(line => line.trim());
    } catch (e) {
        return []; //no log file yet
    } finally {
        await handle?.close();
    }
}
