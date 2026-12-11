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

        handlers: {
            description: "Handlers this worker has, and which of them may be scheduled from here",
            handler() {
                return { handlers: TASKS.handlers(), longjobs: LONGJOBS.types().map(t => ({ type: t.type, remote: t.remote })) };
            }
        },

        schedule: {
            description: "Adds or changes a task that runs a handler registered with remote: true. Not for tasks from logiks.json or code",
            params: {
                name: "string",
                handler: { type: "string", optional: true },
                longjob: { type: "string", optional: true },
                cron: { type: "string", optional: true },
                every: [{ type: "string", optional: true }, { type: "number", optional: true }],
                at: { type: "string", optional: true },
                tz: { type: "string", optional: true },
                params: { type: "object", optional: true },
                enabled: { type: "boolean", optional: true },
                singleton: { type: "boolean", optional: true },
                maxAttempts: { type: "number", integer: true, min: 1, max: 20, optional: true },
                timeoutMs: { type: "number", min: 0, optional: true },
                catchup: { type: "enum", values: ["once", "skip"], optional: true },
                pauseAfter: { type: "number", integer: true, min: 0, optional: true }
            },
            handler(ctx) {
                const def = ctx.params;

                if (def.handler && !TASKS.handlers().some(h => h.name === def.handler && h.remote)) {
                    throw new LogiksError("This handler cannot be scheduled remotely", 403, "TASK_HANDLER_NOT_REMOTE");
                }
                if (def.longjob && !LONGJOBS.types().some(t => t.type === def.longjob && t.remote)) {
                    throw new LogiksError("This job type cannot be started remotely", 403, "TASK_HANDLER_NOT_REMOTE");
                }
                const old = TASKS.get(def.name);
                if (old && old.source !== "remote") {
                    throw new LogiksError("A task with this name comes from logiks.json or code", 409, "TASK_NOT_REMOTE");
                }

                try {
                    return { task: TASKS.schedule(def, "remote") };
                } catch (err) {
                    throw new LogiksError(err.message, 422, "TASK_INVALID");
                }
            }
        },

        unschedule: {
            description: "Removes a task that was scheduled through worker.tasks.schedule",
            params: { name: "string" },
            handler(ctx) {
                const task = findTask(ctx.params.name);
                if (task.source !== "remote") {
                    throw new LogiksError("Only tasks scheduled remotely can be removed here", 409, "TASK_NOT_REMOTE");
                }
                TASKS.unschedule(ctx.params.name);
                return { removed: ctx.params.name };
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
