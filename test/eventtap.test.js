const { test } = require("node:test");
const assert = require("node:assert");

process.env.ENABLE_EVENT_LOG = "true";
const tap = require("../helpers/eventtap.js");

test("an emitted event is sent to the AppServer as logs.event, secrets hidden", () => {
    const sent = [];
    const broker = { nodeID: "worker-t", emit: (name, payload) => { sent.push({ name, payload }); return Promise.resolve(); } };
    tap.middleware.created(broker);

    const passed = [];
    tap.middleware.emit((...a) => passed.push(a))("order.created", { id: 1, token: "abc" }, { parentCtx: { action: { name: "orders.save" }, service: { name: "orders" }, meta: { user: { username: "sam" } } } });
    assert.equal(passed.length, 1, "the event is still sent on");

    tap.flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].name, "logs.event");
    const row = sent[0].payload.rows[0];
    assert.equal(row.event_name, "order.created");
    assert.equal(row.source_node, "worker-t");
    assert.equal(row.user_id, "sam");
    assert.deepEqual(JSON.parse(row.payload), { id: 1, token: "***" });
});

test("internal and excluded events are not sent, nor anything when it is switched off", () => {
    assert.equal(tap.describe("$node.connected", {}, null, "emit"), null);
    assert.equal(tap.describe("logs.event", {}, null, "emit"), null);
    assert.equal(tap.describe("logs.audit", {}, null, "emit"), null);
    process.env.ENABLE_EVENT_LOG = "false";
    assert.equal(tap.describe("order.created", {}, null, "emit"), null);
});

test("personal data and secrets are hidden, ids and numbers are not", () => {
    process.env.ENABLE_EVENT_LOG = "true";
    const row = tap.describe("contact.saved", { note: "mail sam@example.com card 4111 1111 1111 1111", email: "a@b.co", orderId: 1700000000123 }, null, "emit");
    assert.deepEqual(JSON.parse(row.payload), { note: "mail [email] card [card]", email: "***", orderId: 1700000000123 });
});

test("a busy worker sends everything it has, 500 rows at a time", () => {
    process.env.ENABLE_EVENT_LOG = "true";
    const sent = [];
    tap.middleware.created({ nodeID: "worker-t", emit: (name, payload) => { sent.push(payload.rows.length); return Promise.resolve(); } });
    sent.length = 0;
    for (let i = 0; i < 1200; i++) tap.middleware.emit(() => {})("busy.event", { i });

    tap.flush();
    assert.deepEqual(sent, [500, 500, 200]);
});
