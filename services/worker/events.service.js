//What happened on this worker: long jobs that failed or finished, tasks that failed or paused, the worker starting
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.events.list", { level: "error" }, { nodeID })

"use strict";

module.exports = {
    name: "worker.events",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        list: {
            description: "Events of this worker, newest first. Keeps the last 1000, over restarts",
            params: {
                type: { type: "string", optional: true },
                level: { type: "enum", values: ["info", "warn", "error"], optional: true },
                afterId: { type: "number", integer: true, min: 0, optional: true, convert: true },
                since: { type: "number", min: 0, optional: true, convert: true },
                limit: { type: "number", integer: true, min: 1, max: 1000, optional: true, convert: true }
            },
            handler(ctx) {
                return EVENTLOG.list(ctx.params);
            }
        }
    }
};
