//Monitoring and control of the scheduled tasks (helpers/tasks.js) on this worker
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.tasks.list", {}, { nodeID })

"use strict";

module.exports = {
    name: "worker.tasks",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        list: {
            description: "Scheduled tasks on this worker, without params and history",
            params: {
                enabled: { type: "boolean", optional: true, convert: true }
            },
            handler(ctx) {
                const { enabled } = ctx.params;
                const tasks = TASKS.list().filter(t => enabled === undefined || t.enabled === enabled);
                return { total: tasks.length, tasks };
            }
        },

        get: {
            description: "One task with its params and its last 20 runs",
            params: { name: "string" },
            handler(ctx) {
                return { task: findTask(ctx.params.name) };
            }
        },

        runNow: {
            description: "Runs a task now, besides its schedule. Returns at once, the result shows in get",
            params: { name: "string" },
            handler(ctx) {
                findTask(ctx.params.name);
                try {
                    return { task: TASKS.runNow(ctx.params.name) };
                } catch (err) {
                    throw new LogiksError(err.message, 409, "TASK_ALREADY_RUNNING");
                }
            }
        },

        enable: {
            description: "Turns a task on again, also after it paused itself from failures",
            params: { name: "string" },
            handler(ctx) {
                findTask(ctx.params.name);
                return { task: TASKS.enable(ctx.params.name) };
            }
        },

        disable: {
            description: "Stops a task from running, it stays saved. A task from logiks.json is on again at the next restart",
            params: { name: "string" },
            handler(ctx) {
                findTask(ctx.params.name);
                return { task: TASKS.disable(ctx.params.name) };
            }
        }
    }
};

function findTask(name) {
    const task = TASKS.get(name);
    if (!task) throw new LogiksError("Task not found on this worker", 404, "TASK_NOT_FOUND");
    return task;
}
