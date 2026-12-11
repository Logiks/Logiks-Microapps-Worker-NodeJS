//Used by cluster.test.js. Starts the real worker (index.js) next to a stand-in AppServer, on one in-process
//transporter, and drives the worker the way the AppServer does. Prints {name, ok, error} for every check.
//usage: node cluster_child.js <root>      (root: a folder for the worker's plugins/ and data/)
const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");

const repo = path.join(__dirname, "..", "..");
const root = process.argv[2];
process.chdir(repo);

Object.assign(process.env, {
    WORKER_ROOT: root, TRANSPORTER: "Fake", TRANSPORTER_SERIALIZER: "json", NODE_ID: "itest", CLUSTER_TOKEN: "tok",
    ENABLE_FILE_EDIT: "true", ENABLE_DBMIGRATION: "false", ENABLE_PLUGINS_INSTALL_DEPS: "false", PLUGINS_WATCH: "true", PLUGIN_LOG_LEVEL: process.env.CLUSTER_LOG || "fatal",
    LONGJOBS_BACKOFF_MS: "20", TASKS_BACKOFF_MS: "20"
});

// ------------------------------------------------------------ the plugin the worker will load

const plugin = path.join(root, "plugins", "shop");
const write = (file, content) => { fs.mkdirSync(path.dirname(path.join(plugin, file)), { recursive: true }); fs.writeFileSync(path.join(plugin, file), content); };
write("logiks.json", JSON.stringify({
    name: "shop", policies: { "shop.view.access": "true" },
    tasks: [{ name: "cleanup", handler: "shop.cleanup", cron: "0 3 * * *" }]
}));
write("routes.json", JSON.stringify({
    enabled: true,
    routes: {
        "/ping": { method: "GET", data: { pong: true } },
        "/who": { method: "GET", data: "SHOP.who" },
        "/rows": { method: "GET", data: "SHOP.rows" },
        "/via": { method: "GET", data: "SHOP.viaCall" },
        "/boom": { method: "GET", data: "SHOP.boom" },
        "/version": { method: "GET", data: "SHOP.version" },
        "/add": { method: "POST", data: "SHOP.plain", params: { name: "string" } }
    }
}));
const API = `
LONGJOBS.register("shop.count", async ctx => { await ctx.each(Array.from({ length: ctx.params.n || 10 }, (_, i) => i), () => {}, { batchSize: 10 }); return { counted: true }; }, { remote: true });
LONGJOBS.register("shop.fail", async () => { throw Object.assign(new Error("shop job failed"), { retryable: false }); }, { remote: true });
LONGJOBS.register("shop.private", async () => {});
let ticks = 0;
TASKS.register("shop.tick", async () => { ticks++; }, { remote: true });
TASKS.register("shop.cleanup", async () => {});
module.exports = {
    who: async (params, ctx) => ctx.meta.user || null,
    rows: async () => await _DB.db_selectQ("appdb", "t", "*"),
    viaCall: async () => await _call("shop.plain", {}),
    plain: async () => "plain",
    boom: async () => { throw new LogiksError("I am a teapot", 418, "TEAPOT"); },
    ticks: async () => ticks,
    version: async () => 1
};
`;
write("api.js", API);
write("menus/m.json", JSON.stringify({ title: "Shop", link: "shop/home" }));
write("forms/f.json", JSON.stringify({ fields: {} }));
write("components/c.jsx", "export default function C() { return <div>v1</div>; }");

// ------------------------------------------------------------ the stand-in AppServer, and a plugin that is not allowed in

const { ServiceBroker } = require(path.join(repo, "node_modules", "moleculer"));
const make = nodeID => new ServiceBroker({ nodeID, namespace: "default", transporter: "Fake", logger: false, requestTimeout: 8000, retryPolicy: { enabled: false } });
const registrations = [], heard = [];

const gateway = make("gateway-1");
gateway.createService({
    name: "system",
    actions: {
        registerWorker(ctx) { registrations.push(ctx.params); return { ok: true }; },
        workerHeartbeat() { return { ok: true }; },
        drainWorker() { return { ok: true }; },
        helpers(ctx) {
            const { cmd, params } = ctx.params;
            if (cmd === "list_helpers") return { status: "success", data: ["_DB"] };
            if (cmd === "_DB.db_selectQ") return { status: "success", data: [{ id: 1, name: "row", asked: params }] };
            return { status: "error", message: "unknown helper " + cmd };
        },
        controllers() { return { status: "success", data: [] }; }
    }
});
gateway.createService({
    name: "listener",
    events: {
        "worker.jobs.failed"(ctx) { heard.push(["worker.jobs.failed", ctx.params]); },
        "worker.tasks.failed"(ctx) { heard.push(["worker.tasks.failed", ctx.params]); }
    }
});
const stranger = make("plugin-x");

// ------------------------------------------------------------ checks

const dbg = m => { if (process.env.CLUSTER_VERBOSE) console.log("DBG", m); };
const results = [];
const check = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); }
    catch (e) { results.push({ name, ok: false, error: String(e && e.message || e).slice(0, 600) + "\n" + String(e && e.stack || "").split("\n").filter(l => l.includes("cluster_child")).slice(0, 2).join("\n") }); }
    if (process.env.CLUSTER_VERBOSE) console.log("CHECK", results[results.length - 1].ok ? "ok  " : "FAIL", name, results[results.length - 1].error || "");
};
const until = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error("timed out waiting: " + fn.toString().slice(0, 120));
        await new Promise(r => setTimeout(r, 50));
    }
};
const call = (action, params, meta) => gateway.call(action, params, meta ? { meta } : undefined);
const rejects = async (promise, test) => {
    try { await promise; } catch (e) { return test(e); }
    throw new Error("did not fail");
};

(async () => {
    await gateway.start(); dbg("gateway started");
    await stranger.start(); dbg("stranger started");
    require(path.join(repo, "index.js"));                                  //the real worker
    await until(() => registrations.length >= 1 && !!global._DB);       //not the helper itself: awaiting it would wait for a promise that never comes
    //the AppServer learns the worker's services a moment after the worker registered
    await until(() => ["shop.shop_ping", "worker.jobs.list", "worker.node.healthCheck"].every(a => gateway.registry.getActionList({}).some(x => x.name === a)));

    await check("the worker registers with the AppServer: token, services, plugins, menus, policies", () => {
        const r = registrations[0];
        assert.match(r.nodeID, /^worker-itest-/);
        assert.equal(r.token, "tok");
        assert.ok(r.services.includes("shop") && r.services.includes("worker.jobs") && r.services.includes("worker.tasks"));
        assert.deepEqual(r.plugins, ["shop"]);
        assert.equal(r.menus["shop-m.json"].title, "Shop");
        assert.equal(r.policies.shop["shop.view.access"], "true");
    });

    await check("a route answers through the cluster, with the results wrapper", async () => {
        assert.deepEqual(await call("shop.shop_ping"), { status: "okay", results: { pong: true } });
    });
    await check("ctx.meta.user from the AppServer reaches the plugin", async () => {
        assert.equal((await call("shop.shop_who", {}, { user: { userId: "u1" } })).results.userId, "u1");
    });
    await check("AppServer helpers (_DB) work inside a plugin function", async () => {
        const rows = (await call("shop.shop_rows")).results;
        assert.equal(rows[0].name, "row");
        assert.deepEqual(rows[0].asked, ["appdb", "t", "*"]);
    });
    await check("_call reaches another function of the plugin through the cluster", async () => {
        assert.equal((await call("shop.shop_via")).results, "plain");
    });
    await check("a LogiksError keeps its status and short code", () => rejects(call("shop.shop_boom"), e => {
        assert.equal(e.code, 418); assert.equal(e.type, "TEAPOT");
    }));
    await check("a request that fails the params check is a 422", () => rejects(call("shop.shop_add", {}), e => assert.equal(e.code, 422)));

    await check("worker.* services are for the AppServer only", async () => {
        await rejects(stranger.call("worker.jobs.list", {}), e => { assert.equal(e.code, 403); assert.equal(e.type, "APPSERVER_ONLY"); });
        assert.equal((await call("worker.node.info")).app, LOGIKS_CONFIG.name);
    });

    await check("health starts ok, with long jobs and tasks in it", async () => {
        const h = await call("worker.node.healthCheck");
        assert.ok(h.checks.longJobs && h.checks.tasks);
        assert.equal(h.checks.longJobs.ok, true);
        assert.equal(h.checks.tasks.ok, true);
    });

    await check("long jobs: only remote types start; a job runs to the end", async () => {
        const types = (await call("worker.jobs.types")).types;
        assert.equal(types.find(t => t.type === "shop.count").remote, true);
        await rejects(call("worker.jobs.start", { type: "shop.private" }), e => assert.equal(e.type, "JOB_NOT_REMOTE"));
        const { job } = await call("worker.jobs.start", { type: "shop.count", params: { n: 35 }, title: "count" });
        const done = await until(async () => { const j = (await call("worker.jobs.get", { id: job.id })).job; return j.status === "completed" && j; });
        assert.equal(done.progress.percent, 100);
    });
    await check("a failed job: the AppServer hears it, the event list has it, health turns degraded", async () => {
        const { job } = await call("worker.jobs.start", { type: "shop.fail" });
        await until(async () => (await call("worker.jobs.get", { id: job.id })).job.status === "failed");
        await until(() => heard.some(([name, p]) => name === "worker.jobs.failed" && p.id === job.id));
        assert.match(heard.find(([, p]) => p.id === job.id)[1].nodeID, /^worker-itest-/);

        const events = (await call("worker.events.list", { type: "jobs", level: "error" })).events;
        assert.ok(events.some(e => e.type === "jobs.failed" && e.message === "shop job failed"));
        assert.ok((await call("worker.events.list", { type: "worker" })).events.some(e => e.type === "worker.started"));

        const h = await call("worker.node.healthCheck");
        assert.equal(h.status, "degraded");
        assert.equal(h.checks.longJobs.ok, false);
        assert.ok((await call("worker.node.stats")).longJobs.byStatus.failed >= 1);
    });

    await check("tasks: a plugin's logiks.json task is there, a remote one can be scheduled and runs", async () => {
        const names = (await call("worker.tasks.list")).tasks.map(t => t.name);
        assert.ok(names.includes("shop:cleanup"));
        await rejects(call("worker.tasks.schedule", { name: "bad", handler: "shop.cleanup", every: "1h" }), e => assert.equal(e.type, "TASK_HANDLER_NOT_REMOTE"));
        await rejects(call("worker.tasks.unschedule", { name: "shop:cleanup" }), e => assert.equal(e.type, "TASK_NOT_REMOTE"));
        await call("worker.tasks.schedule", { name: "ticker", handler: "shop.tick", every: "1s" });
        await until(async () => (await call("worker.tasks.get", { name: "ticker" })).task.runs >= 1, 5000);
        assert.ok((await call("shop.ticks")) >= 1);
        await call("worker.tasks.unschedule", { name: "ticker" });
    });

    await check("the plugin can be checked remotely", async () => {
        const r = await call("worker.dev.validatePlugin", { plugin: "shop" });
        assert.equal(r.status, "pass", JSON.stringify(r.results));
    });

    await check("a changed .jsx is served new at once, and a broken one is a 422 with the reason", async () => {
        const src = () => call("shop.source", { folder: "components", file: "c.js" });
        assert.match(await src(), /v1/);
        const put = await call("worker.files.putFile", { plugin: "shop", file: "components/c.jsx", content: "export default function C() { return <div>v2</div>; }" });
        assert.equal(put.reloadable, false);
        assert.match(await src(), /v2/);
        await call("worker.files.putFile", { plugin: "shop", file: "components/c.jsx", content: "export default function C() { return <div>oops; }" });
        await rejects(src(), e => { assert.equal(e.code, 422); assert.equal(e.type, "JSX_COMPILE_FAILED"); assert.match(e.message, /JSX compile failed: .+/); });
    });

    await check("server code changed through worker.files is loaded by worker.plugins.reload, and the AppServer is told again", async () => {
        assert.equal((await call("shop.shop_version")).results, 1);
        const before = registrations.length;
        const put = await call("worker.files.putFile", { plugin: "shop", file: "api.js", content: API.replace("version: async () => 1", "version: async () => 2") });
        assert.equal(put.restartRequired, true);
        assert.equal(put.reloadable, true);
        const r = await call("worker.plugins.reload", { plugin: "shop" });
        assert.deepEqual(r, { plugin: "shop", loaded: true });
        assert.equal((await call("shop.shop_version")).results, 2);
        await until(() => registrations.length > before);
        assert.equal((await call("shop.shop_ping")).results.pong, true, "routes are back");
        assert.ok((await call("worker.tasks.list")).tasks.some(t => t.name === "shop:cleanup"), "its tasks are still there");
    });

    await check("with PLUGINS_WATCH, saving api.js on disk reloads the plugin by itself", async () => {
        fs.writeFileSync(path.join(plugin, "api.js"), API.replace("version: async () => 1", "version: async () => 3"));
        await until(async () => (await call("shop.shop_version")).results === 3, 8000);
    });

    await check("a plugin folder that is switched off is taken away by a reload", async () => {
        fs.renameSync(plugin, path.join(root, "plugins", "z_shop"));
        const r = await call("worker.plugins.reload", { plugin: "shop" }).catch(e => ({ error: e.type }));
        assert.ok(r.error === "PLUGIN_NOT_FOUND" || r.loaded === false, JSON.stringify(r));
        await rejects(call("shop.shop_ping"), e => assert.ok(/not found|NOT_FOUND/i.test(e.message + e.type)));
    });

    console.log("RESULTS " + JSON.stringify(results));
    process.exit(0);
})().catch(e => { console.log("RESULTS " + JSON.stringify([{ name: "the scenario ran", ok: false, error: String(e && e.stack || e) }])); process.exit(1); });
