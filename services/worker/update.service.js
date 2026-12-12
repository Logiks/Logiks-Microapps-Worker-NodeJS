//Updating this worker's own code from its git repository
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.update.check", {}, { nodeID })
//
//  info      commit, branch, remote and whether files have uncommitted changes, and the state of the last update
//  check     fetches from the remote, says how many commits the worker is behind
//  apply     fast-forwards the code, runs npm install when package.json changed, then restarts the worker
//  rollback  puts the code back to the commit before the last update (or one you name), and restarts
//
//If the update fails before the restart (git, npm install), the code is put back at once. A new version which
//starts badly cannot be undone by the worker itself, as it is not running. Its update stays "restarting" in
//temp/update-state.json, and rollback puts the old commit back. A version which has been running for 30 seconds
//is marked "confirmed".
//Needs ENABLE_APP_UPDATE=true, and a supervisor (PM2, Docker or Kubernetes) to start the worker again.

"use strict";

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const GITOPS = require("../../lib/gitops");

const CONFIRM_AFTER_MS = 30000;
const PACKAGE_FILES = ["package.json", "package-lock.json"];

const root = () => LOGIKS_CONFIG.ROOT_PATH;
const stateFile = () => path.join(root(), "temp", "update-state.json");

function readState() {
    try { return JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch (e) { return null; }
}

function writeState(state) {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
}

function assertEnabled() {
    if (process.env.ENABLE_APP_UPDATE !== "true") throw new LogiksError("Updating the application is disabled on this worker (ENABLE_APP_UPDATE)", 403, "APP_UPDATE_DISABLED");
}

function hasSupervisor() {
    return process.env.pm_id !== undefined || process.env.KUBERNETES_SERVICE_HOST !== undefined || fs.existsSync("/.dockerenv");
}

function npmInstall() {
    return new Promise((resolve, reject) => {
        execFile("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], { cwd: root(), timeout: 600000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(new LogiksError("npm install failed: " + String(stderr || err.message).trim().substring(0, 300), 500, "NPM_INSTALL_FAILED"));
            resolve();
        });
    });
}

function restartSoon(who) {
    console.log("APP_UPDATE_RESTART by", who);
    setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);        //the supervisor starts it again
}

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

module.exports = {
    name: "worker.update",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        info: {
            description: "Version of the code of this worker and the state of the last update",
            handler: wrap(async function () {
                const repo = GITOPS.isRepo(root());
                return {
                    nodeID: this.broker.nodeID,
                    version: LOGIKS_CONFIG.version,
                    updatesEnabled: process.env.ENABLE_APP_UPDATE === "true",
                    supervised: hasSupervisor(),
                    repository: repo ? await GITOPS.info(root()) : null,
                    state: readState()
                };
            })
        },

        check: {
            description: "Fetch from the remote and say how far behind this worker is",
            handler: wrap(async function () {
                return { nodeID: this.broker.nodeID, ...(await GITOPS.check(root())) };
            })
        },

        apply: {
            description: "Fast-forward the code, install packages if they changed, and restart",
            params: { restart: { type: "boolean", optional: true, default: true } },
            handler: wrap(async function (ctx) {
                assertEnabled();
                if (ctx.params.restart && !hasSupervisor()) throw new LogiksError("Restart needs the worker to run under PM2, Docker or Kubernetes", 409, "RESTART_NOT_AVAILABLE");

                const result = await GITOPS.update(root(), async change => {
                    if (change.files.some(f => PACKAGE_FILES.includes(f))) await npmInstall();
                });

                if (result.updated) {
                    writeState({ status: ctx.params.restart ? "restarting" : "updated", from: result.from, to: result.to, at: new Date().toISOString(), by: ctx.meta.user?.userId || "unknown" });
                    if (ctx.params.restart) restartSoon(ctx.meta.user?.userId || "unknown");
                }

                return { status: "success", ...result, restarting: !!(result.updated && ctx.params.restart) };
            })
        },

        rollback: {
            description: "Put the code back to the commit before the last update, or to a commit, and restart",
            params: { commit: { type: "string", optional: true }, restart: { type: "boolean", optional: true, default: true } },
            handler: wrap(async function (ctx) {
                assertEnabled();
                const state = readState();
                const commit = ctx.params.commit || state?.from;
                if (!commit) throw new LogiksError("There is no earlier commit known. Send commit.", 404, "NO_PREVIOUS_COMMIT");
                if (ctx.params.restart && !hasSupervisor()) throw new LogiksError("Restart needs the worker to run under PM2, Docker or Kubernetes", 409, "RESTART_NOT_AVAILABLE");

                const before = await GITOPS.info(root());
                const after = await GITOPS.rollback(root(), commit);

                const files = (await GITOPS.run(root(), ["diff", "--name-only", before.commit, after.commit])).split("\n");
                if (files.some(f => PACKAGE_FILES.includes(f))) await npmInstall();

                writeState({ status: "rolled-back", from: before.commit, to: after.commit, at: new Date().toISOString(), by: ctx.meta.user?.userId || "unknown" });
                if (ctx.params.restart) restartSoon(ctx.meta.user?.userId || "unknown");

                return { status: "success", from: before.commit, to: after.commit, restarting: !!ctx.params.restart };
            })
        }
    },

    started() {
        const state = readState();
        if (state?.status !== "restarting") return;

        //the new code is running. Once it has run for a while without stopping it counts as good.
        const timer = setTimeout(() => writeState({ ...state, status: "confirmed", confirmedAt: new Date().toISOString() }), CONFIRM_AFTER_MS);
        timer.unref();
    }
};
