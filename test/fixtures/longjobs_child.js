//Used by longjobs.test.js: a worker that dies in the middle of a job, and one that starts after it
//usage: node longjobs_child.js <crash|slow|check> <dir> [maxAttempts]
const [mode, dir, maxAttempts] = process.argv.slice(2);
global.LOGIKS_CONFIG = { ROOT_PATH: process.cwd() };
process.env.LONGJOBS_DIR = dir;
process.env.INSTANCE_DIR = require("path").join(dir, "instances");
process.env.NODE_ID = "child";
process.env.LONGJOBS_BACKOFF_MS = "20";
const LONGJOBS = require("../../helpers/longjobs.js");

LONGJOBS.register("loop", async ctx => {
    const items = Array.from({ length: 2000 }, (_, i) => i);
    await ctx.each(items, async i => {
        if (mode === "crash" && i === 900) process.exit(1);          //the worker goes down here
        await new Promise(r => mode === "slow" ? setTimeout(r, 2) : setImmediate(r));
    }, { batchSize: 100 });
    return { n: items.length };
});
LONGJOBS.resume();

if (mode === "crash" || mode === "slow") {
    if (!LONGJOBS.list().length) LONGJOBS.start("loop", {}, { maxAttempts: Number(maxAttempts) || 3 });     //a restart resumes the job it finds
} else {
    setTimeout(() => {
        const j = LONGJOBS.list()[0];
        console.log(JSON.stringify({ status: j.status, progress: j.progress, resumed: j.resumed, attempts: j.attempts, error: j.error && j.error.message }));
        process.exit(0);
    }, 1500);
}
