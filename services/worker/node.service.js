//Monitoring and control of this worker
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.node.stats", {}, { nodeID })

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");

const LOOP_RESOLUTION_MS = 20;
const SLOW_LOOP_MS = 200;
const HEARTBEAT_LATE_MS = 30_000;

const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
let lastCpu = { usage: process.cpuUsage(), time: Date.now() };
let loopTimer = null;
let restarting = false;

module.exports = {
    name: "worker.node",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        info: {
            description: "What this worker is",
            handler() {
                return {
                    nodeID: this.broker.nodeID,
                    namespace: this.broker.namespace,
                    color: this.broker.metadata.color,
                    app: LOGIKS_CONFIG.name,
                    version: LOGIKS_CONFIG.version,
                    nodeVersion: process.version,
                    host: os.hostname(),
                    platform: process.platform,
                    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
                    services: this.broker.registry.getServiceList({ onlyLocal: true })
                        .map(s => s.name).filter(name => !name.startsWith("$")),
                    fileEdit: process.env.ENABLE_FILE_EDIT === "true"
                };
            }
        },

        stats: {
            description: "Current load of this worker",
            handler() {
                const memory = process.memoryUsage();

                return {
                    uptimeSeconds: Math.round(process.uptime()),
                    cpuPercent: cpuPercent(),
                    eventLoopLagMs: loopLag(),
                    memoryMB: {
                        rss: toMB(memory.rss),
                        heapUsed: toMB(memory.heapUsed),
                        heapTotal: toMB(memory.heapTotal)
                    },
                    server: {
                        cpus: os.cpus().length,
                        loadAverage: os.loadavg(),
                        totalMemoryMB: toMB(os.totalmem()),
                        freeMemoryMB: toMB(os.freemem())
                    },
                    runningJobs: otherJobs().length,
                    longJobs: LONGJOBS.stats()
                };
            }
        },

        healthCheck: {
            description: "Is this worker working properly",
            handler() {
                const failedPlugins = pluginList(this.broker).filter(p => p.problem).map(p => p.name);
                const heartbeat = BOOSTRAP.lastHeartbeat();

                const checks = {
                    plugins: { ok: failedPlugins.length === 0, failed: failedPlugins },
                    longJobs: LONGJOBS.health(),
                    tasks: TASKS.health(),
                    appServer: { ok: Date.now() - heartbeat < HEARTBEAT_LATE_MS, lastHeartbeat: heartbeat },
                    eventLoop: { ok: loopLag() < SLOW_LOOP_MS, lagMs: loopLag() }
                };

                return {
                    status: Object.values(checks).every(c => c.ok) ? "ok" : "degraded",
                    timestamp: new Date().toISOString(),
                    checks
                };
            }
        },

        processInfo: {
            description: "Details of the running process",
            handler() {
                const env = process.env; //only picked values, the rest has secrets

                return {
                    pid: process.pid,
                    ppid: process.ppid,
                    cwd: process.cwd(),
                    versions: process.versions,
                    resourceUsage: process.resourceUsage(),
                    openResources: _.countBy(process.getActiveResourcesInfo()),
                    pm2: !isPM2() ? null : {
                        id: env.pm_id,
                        name: env.name,
                        mode: env.exec_mode,
                        restarts: Number(env.restart_time),
                        maxMemoryRestart: env.max_memory_restart
                    }
                };
            }
        },

        jobs: {
            description: "Requests running on this worker right now",
            handler() {
                return { jobs: otherJobs() };
            }
        },

        listPlugins: {
            description: "Plugins on this worker and their state",
            handler() {
                return { plugins: pluginList(this.broker) };
            }
        },

        restart: {
            description: "Finishes running requests and restarts the worker",
            handler(ctx) {
                //without PM2, Docker or Kubernetes nothing would start the worker again
                if (!hasSupervisor()) {
                    throw new LogiksError("Restart needs the worker to run under PM2, Docker or Kubernetes", 409, "RESTART_NOT_AVAILABLE");
                }

                if (!restarting) {
                    restarting = true;
                    console.log("WORKER_RESTART by", ctx.meta.user?.userId || "unknown");

                    //same path as a normal stop: drain, finish requests, exit. PM2, Docker or Kubernetes then starts it again
                    setTimeout(() => process.kill(process.pid, "SIGTERM"), 500);
                }

                return { message: "Restart initiated" };
            }
        }
    },

    started() {
        loopDelay.enable();
        loopTimer = setInterval(() => loopDelay.reset(), 60_000); //lag of the last minute only
        loopTimer.unref();
    },

    stopped() {
        loopDelay.disable();
        clearInterval(loopTimer);
    }
};

function isPM2() {
    return process.env.pm_id !== undefined;
}

//Docker (restart policy) and Kubernetes (the pod) start a container again when its process exits
function hasSupervisor() {
    return isPM2() || process.env.KUBERNETES_SERVICE_HOST !== undefined || require("fs").existsSync("/.dockerenv");
}

function toMB(bytes) {
    return Math.round(bytes / 1024 / 1024);
}

//Of one CPU core, since the last time this was asked
function cpuPercent() {
    const used = process.cpuUsage(lastCpu.usage);
    const elapsedMs = Math.max(1, Date.now() - lastCpu.time);
    lastCpu = { usage: process.cpuUsage(), time: Date.now() };

    return Math.round((used.user + used.system) / 10 / elapsedMs);
}

//How late timers are running, a high value means the worker is blocked
function loopLag() {
    const p99 = loopDelay.percentile(99) / 1e6;
    return Math.max(0, Math.round(p99 - LOOP_RESOLUTION_MS));
}

//Running requests, leaving out the monitoring calls
function otherJobs() {
    return ACTIVITY.list().filter(job => !job.action.startsWith("worker."));
}

function pluginList(broker) {
    return PLUGINS.listPluginFolders().map(name => {
        const config = PLUGINS.getConfig(name);
        const actions = broker.getLocalService(name)?.schema.actions || {};
        const hasApi = fs.existsSync(path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", name, "api.js"));

        let problem = null;
        if (!config) problem = "Not loaded, check logiks.json or restart if it is new";
        else if (hasApi && !PLUGINS.getController(name)) problem = "api.js failed to load";

        return {
            name,
            problem,
            version: config?.version,
            description: config?.description,
            express: !!config?.express,
            routes: Object.values(actions)
                .filter(a => a.rest?.fullPath)
                .map(a => `${a.rest.method} ${a.rest.fullPath}`)
        };
    });
}
