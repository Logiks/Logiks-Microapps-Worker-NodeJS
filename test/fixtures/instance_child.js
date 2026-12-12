//Used by instance.test.js: one worker process that shares NODE_ID and the data folder with others.
//usage: node instance_child.js <dir>. Reads commands from stdin, answers with one JSON line each:
//  work    start a long job that runs for a long time and a task, then answer once the job has saved a checkpoint
//  adopt   take over what stopped workers left, answer with the counts and who owns what now
//  quit    exit
const path = require("path");
const fs = require("fs");
const dir = process.argv[2];
global.LOGIKS_CONFIG = { ROOT_PATH: dir };
Object.assign(process.env, { NODE_ID: "n", LONGJOBS_DIR: path.join(dir, "jobs"), TASKS_DIR: path.join(dir, "tasks"), INSTANCE_DIR: path.join(dir, "instances"), LONGJOBS_BACKOFF_MS: "20" });
const LONGJOBS = require("../../helpers/longjobs.js"), TASKS = require("../../helpers/tasks.js"), INSTANCE = require("../../helpers/instance.js");

LONGJOBS.register("loop", async ctx => { await ctx.each(Array.from({ length: 1e6 }, (_, i) => i), () => new Promise(r => setTimeout(r, 1)), { batchSize: 10 }); });
TASKS.register("h", async () => {});
LONGJOBS.resume();
TASKS.resume();
const say = o => console.log(JSON.stringify(o));
say({ id: INSTANCE.id() });

const owners = d => fs.readdirSync(path.join(dir, d)).filter(f => f.endsWith(".json")).map(f => f.replace(".json", ""));
require("readline").createInterface({ input: process.stdin }).on("line", async cmd => {
    if (cmd === "work") {
        LONGJOBS.start("loop", {});
        TASKS.schedule({ name: "mine-" + INSTANCE.id(), handler: "h", every: "1h" }, "remote");
        await new Promise(r => setTimeout(r, 1500));            //a checkpoint is written every second
        say({ worked: true });
    } else if (cmd === "adopt") {
        say({ jobs: LONGJOBS.adopt(), tasks: TASKS.adopt(), myJobs: LONGJOBS.list().length, myTasks: TASKS.list().map(t => t.name), taskFiles: owners("tasks") });
    } else if (cmd === "quit") process.exit(0);
});
