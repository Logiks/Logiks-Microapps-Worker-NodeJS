//Monitoring and control of the long running jobs (helpers/longjobs.js) on this worker
//Called by the AppServer on a specific worker, eg:
//  ctx.call("worker.jobs.list", { status: "running" }, { nodeID })
//
//Not to be confused with worker.node.jobs, which lists the requests running right now.

"use strict";

const STATUSES = ["queued", "running", "retrying", "paused", "completed", "failed", "cancelled"];

module.exports = {
    name: "worker.jobs",

    hooks: {
        before: {
            "*": function (ctx) { COMMONS.assertAppServer(ctx); }
        }
    },

    actions: {
        list: {
            description: "Long jobs on this worker, newest first, without params, state and logs",
            params: {
                status: { type: "enum", values: STATUSES, optional: true },
                type: { type: "string", optional: true },
                limit: { type: "number", integer: true, min: 1, max: 500, optional: true, convert: true }
            },
            handler(ctx) {
                const { status, type, limit = 100 } = ctx.params;
                const jobs = LONGJOBS.list({ status, type });
                return { total: jobs.length, jobs: jobs.slice(0, limit) };
            }
        },

        get: {
            description: "One job with its params, checkpoint state and last log lines",
            params: { id: "string" },
            handler(ctx) {
                return { job: findJob(ctx.params.id) };
            }
        },

        stats: {
            description: "How many jobs are running, waiting and in each status",
            handler() {
                return LONGJOBS.stats();
            }
        },

        types: {
            description: "Job types this worker can run, and which of them may be started from here",
            handler() {
                return { types: LONGJOBS.types() };
            }
        },

        start: {
            description: "Starts a job of a type that was registered with remote: true",
            params: {
                type: "string",
                params: { type: "object", optional: true },
                title: { type: "string", optional: true },
                key: { type: "string", optional: true },
                priority: { type: "number", optional: true, convert: true },
                timeoutMs: { type: "number", min: 0, optional: true, convert: true },
                stallMs: { type: "number", min: 0, optional: true, convert: true }
            },
            async handler(ctx) {
                const { type, params, ...opts } = ctx.params;
                const known = LONGJOBS.types().find(t => t.type === type);
                if (!known) throw new LogiksError("No job of this type on this worker", 404, "JOB_TYPE_NOT_FOUND");
                if (!known.remote) throw new LogiksError("This job type cannot be started remotely", 403, "JOB_NOT_REMOTE");

                return { job: await LONGJOBS.start(type, params || {}, opts) };
            }
        },

        cancel: {
            description: "Stops a queued, running, retrying or paused job. A running one stops at its next checkpoint step",
            params: { id: "string" },
            handler(ctx) {
                findJob(ctx.params.id);
                if (!LONGJOBS.cancel(ctx.params.id)) {
                    throw new LogiksError("Job has already finished", 409, "JOB_NOT_ACTIVE");
                }
                return { job: LONGJOBS.get(ctx.params.id) };
            }
        },

        pause: {
            description: "Holds a queued, running or retrying job back. A running one stops at its next checkpoint step and keeps it",
            params: { id: "string" },
            handler(ctx) {
                findJob(ctx.params.id);
                if (!LONGJOBS.pause(ctx.params.id)) {
                    throw new LogiksError("Only a queued, running or retrying job can be paused", 409, "JOB_NOT_PAUSABLE");
                }
                return { job: LONGJOBS.get(ctx.params.id) };
            }
        },

        resume: {
            description: "Lets a paused job continue from its checkpoint",
            params: { id: "string" },
            handler(ctx) {
                findJob(ctx.params.id);
                if (!LONGJOBS.unpause(ctx.params.id)) {
                    throw new LogiksError("Job is not paused", 409, "JOB_NOT_PAUSED");
                }
                return { job: LONGJOBS.get(ctx.params.id) };
            }
        },

        retry: {
            description: "Runs a failed or cancelled job again, from its last checkpoint",
            params: { id: "string" },
            handler(ctx) {
                findJob(ctx.params.id);
                if (!LONGJOBS.retry(ctx.params.id)) {
                    throw new LogiksError("Only failed or cancelled jobs can be retried", 409, "JOB_NOT_RETRYABLE");
                }
                return { job: LONGJOBS.get(ctx.params.id) };
            }
        }
    }
};

function findJob(id) {
    const job = LONGJOBS.get(id);
    if (!job) throw new LogiksError("Job not found on this worker", 404, "JOB_NOT_FOUND");
    return job;
}
