//connect() in helpers/boostrap.js, on a stand-in broker: one registration at a time, only the AppServer counts, clean drain
const { test } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("events");

global.log_error = () => {};
global.LOGIKS_CONFIG = { ROOT_PATH: "/tmp" };
global.PLUGINS = { getMenus: async () => [], listPlugins: () => [], listPluginPolicies: () => ({}) };
global.BASEAPP = { connect: async () => {} };
process.env.REGISTER_RETRY_MS = "10";
const BOOT = require("../helpers/boostrap.js");

function fakeBroker({ failFirst = 0, drainFails = false } = {}) {
    const log = { calls: [], stopped: 0 };
    let fails = failFirst;
    const logger = { info() {}, warn() {}, error() {} };
    return Object.assign(log, {
        nodeID: "w1", metadata: {}, PROTOCOL_VERSION: "5", MOLECULER_VERSION: "0.15.2",
        logger, localBus: new EventEmitter(), registry: { getServiceList: () => [{ name: "node" }] },
        start: async () => {},
        stop: async () => { log.stopped++; },
        call: async (action) => {
            log.calls.push(action);
            if (action === "system.registerWorker" && fails-- > 0) throw Object.assign(new Error("nope"), { type: "SERVICE_NOT_FOUND" });
            if (action === "system.drainWorker" && drainFails) throw new Error("drain down");
            return { ok: true };
        }
    });
}
const count = (b, a) => b.calls.filter(c => c === a).length;
const tick = ms => new Promise(r => setTimeout(r, ms));

test("registers once at startup and reports connected once; retries until the AppServer answers", async () => {
    const b = fakeBroker({ failFirst: 2 }), states = [];
    await BOOT.connect(b, s => states.push(s));
    assert.strictEqual(count(b, "system.registerWorker"), 3);
    assert.deepStrictEqual(states, [true]);
    await BOOT.shutdown("test", { exit: false });
});

test("other nodes joining or leaving do nothing; the AppServer joining registers once even if signalled twice", async () => {
    const b = fakeBroker(), states = [];
    await BOOT.connect(b, s => states.push(s));
    const base = count(b, "system.registerWorker");

    b.localBus.emit("$node.connected", { node: { id: "worker-2", services: [{ name: "node" }] } });
    b.localBus.emit("$node.disconnected", { node: { id: "worker-2", services: [{ name: "node" }] } });
    await tick(30);
    assert.strictEqual(count(b, "system.registerWorker"), base);
    assert.deepStrictEqual(states, [true]);

    const gw = { id: "gw", services: [{ name: "system" }] };
    b.localBus.emit("$node.disconnected", { node: gw });
    assert.deepStrictEqual(states, [true, false]);
    b.localBus.emit("$node.connected", { node: gw });
    b.localBus.emit("$node.connected", { node: gw });
    await tick(30);
    assert.strictEqual(count(b, "system.registerWorker"), base + 1);
    assert.deepStrictEqual(states, [true, false, true]);
    await BOOT.shutdown("test", { exit: false });
});

test("shutdown stops the broker even when the drain notice fails, and a second call waits for the first", async () => {
    const b = fakeBroker({ drainFails: true });
    await BOOT.connect(b, () => {});
    const [a, c] = await Promise.all([BOOT.shutdown("SIGTERM", { exit: false }), BOOT.shutdown("SIGTERM", { exit: false })]);
    assert.strictEqual(b.stopped, 1);
    assert.strictEqual(a, 1);
    assert.strictEqual(c, 1);
});
