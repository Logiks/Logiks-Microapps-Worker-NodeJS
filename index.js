/*
 * The starting file for the microapp service, this loads all other required files and initiates the processes.
 * 
 * @author : Bismay <bismay@smartinfologiks.com>
 * */
require("dotenv").config();

//Settings the AppServer sent the last time, before any helper reads its environment
require("./lib/remoteconfig").loadCached();

global._ENV = {SERVICES:[], HELPERS: [], CONTROLLERS: []};

global._ = require("lodash");
global.fs = require("fs");
global.path = require("path");
global.axios = require("axios");
global.moment = require("moment");

global.LOGIKS_CONFIG = JSON.parse(fs.readFileSync("./logiks.json", "utf8"));
LOGIKS_CONFIG.ROOT_PATH = process.env.WORKER_ROOT || __dirname;       //WORKER_ROOT is for tests: a folder holding its own plugins/ and data/

//console.log(LOGIKS_CONFIG);

//Load all helpers
fs.readdirSync('./helpers/').forEach(function(file) {
    if ((file.indexOf(".js") > 0 && (file.indexOf(".js") + 3 == file.length))) {
        var filePath = path.resolve('./helpers/' + file);
        var clsName = file.replace('.js','').toUpperCase();

        _ENV.HELPERS.push(clsName);
        global[clsName] = require(filePath);
    }
});

//Load all controllers
fs.readdirSync('./controllers/').forEach(function(file) {
    if ((file.indexOf(".js") > 0 && (file.indexOf(".js") + 3 == file.length))) {
        var filePath = path.resolve('./controllers/' + file);
        var clsName = file.replace('.js','').toUpperCase();

        _ENV.CONTROLLERS.push(clsName);
        global[clsName] = require(filePath);

        if(typeof global[clsName]["initialize"] == "function") {
            global[clsName].initialize();
        }
    }
});

//One line of what happened, for the saved list that worker.events.list gives. No params, no stacks
function logEvent(prefix, name, p) {
    const jobs = prefix === "worker.jobs";
    EVENTLOG.record(`${jobs ? "jobs" : "tasks"}.${name}`, jobs
        ? { subject: p.title || p.type, id: p.id, jobType: p.type, message: p.error && p.error.message, attempts: p.attempts, progress: p.progress && p.progress.percent }
        : { subject: p.task, message: p.error, attempts: p.attempts, failures: p.failures },
        name === "failed" ? "error" : name === "paused" ? "warn" : "info");
}

async function main() {
    const broker = await BOOSTRAP.start();

    //Tell the cluster when a long job or a scheduled task fails, eg. the AppServer listens to "worker.jobs.failed"
    for(const [helper, prefix, names] of [[LONGJOBS, "worker.jobs", ["failed", "completed", "cancelled"]], [TASKS, "worker.tasks", ["failed", "paused"]]]) {
        for(const name of names) {
            helper.events.on(name, payload => {
                logEvent(prefix, name, payload);
                Promise.resolve(broker.broadcast(`${prefix}.${name}`, { nodeID: broker.nodeID, ...payload })).catch(() => {});
            });
        }
    }

    await PLUGINS.loadPlugins(broker);
    await PLUGINS.checkDependencies(broker);
    await PLUGINS.activatePlugins(broker);
    PLUGINS.watchPlugins(broker);       //only with PLUGINS_WATCH=true

    //after plugins, so their LONGJOBS.register() calls are in place for the jobs left from the last run
    LONGJOBS.resume();
    TASKS.resume();       //after LONGJOBS, a task can start a longjob
    EVENTLOG.record("worker.started", { subject: LOGIKS_CONFIG.name, message: `v${LOGIKS_CONFIG.version}, pid ${process.pid}` });

    BOOSTRAP.connect(broker, async function(connected) {
        if(connected) {
            //Connected to appserver
            if(process.env.ENABLE_DBMIGRATION=="true") {
                //a migration that cannot run (the AppServer has no DBMIGRATOR, a bad schema) must not take the worker down
                Promise.resolve().then(() => BASEAPP.runPluginMigration()).catch(e => log_error("DB migration failed:", e.message));
            }
        } else {
            //Failed to connect to appserver
        }
    });
}

//starting the application service
main();
