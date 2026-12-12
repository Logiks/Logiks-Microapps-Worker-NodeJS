//Used by tasks.test.js: a worker that dies in the middle of two task runs, and one that starts after it
//usage: node tasks_child.js <setup|check> <dir>
const [mode, dir] = process.argv.slice(2);
global.LOGIKS_CONFIG = { ROOT_PATH: process.cwd(), tasks: [{ name: "a", handler: "h", every: "1h" }] };
if (mode === "setup") LOGIKS_CONFIG.tasks.push({ name: "b", handler: "h", every: "1h" });     //removed again in "check"
process.env.TASKS_DIR = dir;
process.env.INSTANCE_DIR = require("path").join(dir, "instances");
process.env.NODE_ID = "child";
const TASKS = require("../../helpers/tasks.js");

let calls = 0;
TASKS.register("h", async () => { calls++; });
TASKS.register("slow", async () => { await new Promise(r => setTimeout(r, 5000)); }, { timeoutMs: 0 });
TASKS.resume();

if (mode === "setup") {
    TASKS.schedule({ name: "once", handler: "slow", every: "1h", catchup: "once" });
    TASKS.schedule({ name: "skip", handler: "slow", every: "1h", catchup: "skip" });
    TASKS.runNow("once");
    TASKS.runNow("skip");
    setTimeout(() => process.exit(1), 200);               //dies while both are running
} else {
    setTimeout(() => {
        const t = n => TASKS.get(n);
        console.log(JSON.stringify({
            names: TASKS.list().map(x => x.name).sort(),
            onceHistory: t("once").history.map(h => h.status),
            skipHistory: t("skip").history.map(h => h.status),
            onceRunsAgain: t("once").isRunning,                  //catchup once: started again at once
            skipWaits: !t("skip").isRunning && t("skip").nextRun > Date.now() + 1000
        }));
        process.exit(0);
    }, 300);
}
