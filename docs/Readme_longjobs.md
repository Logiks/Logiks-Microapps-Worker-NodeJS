# Long jobs

For work that takes minutes or hours (eg. a loop over 100000 records). A long job is saved to disk,
continues from its last checkpoint after a restart, retries on errors, can be paused, has a time limit
and can be monitored.
Helper: [helpers/longjobs.js](../helpers/longjobs.js), global `LONGJOBS`.

For work that must start at a given time, see [Scheduled tasks](Readme_tasks.md). A task can start a long job.

## Using it

Register the handler once at startup (a plugin or controller). Handlers are matched by name because a
function cannot be saved to disk, only the job's type, params and checkpoint are.

```js
LONGJOBS.register("crm.recalculate", async (ctx) => {
    const ids = await loadIds(ctx.params.filter);          // must come out in the same order every time
    await ctx.each(ids, async (id) => { await recalc(id); }, { batchSize: 200 });
    return { done: true };                                 // saved as job.result
}, { maxAttempts: 5, timeoutMs: 3600_000 });
```

Start it. This returns at once with the job:

```js
const job = await LONGJOBS.start("crm.recalculate", { filter: "active" }, { title: "Recalculate", key: "recalc-active" });
```

## Options

Given to `register()` as the default for the type, and to `start()` for one job.

| Option | | Default |
| --- | --- | --- |
| `maxAttempts` | Tries before the job fails | `3` |
| `timeoutMs` | One attempt may take at most this long. `0` for no limit | `LONGJOBS_TIMEOUT_MIN`, else none |
| `stallMs` | An attempt that shows no sign of life (a `ctx.each` step, `progress`, `log` or `save`) for this long fails. `0` for off | `0` |
| `priority` | Higher runs first when jobs wait for a free slot, equal ones in the order they were started | `0` |
| `key` | `start()` only. While a job with this key is not finished, starting again returns it | |
| `title` | `start()` only. A name to show | the type |
| `remote` | `register()` only. `true` lets the AppServer start this type, see below | `false` |

A timed out or silent attempt fails and is retried like any failed attempt. A handler that ignores
`ctx.check()` and `ctx.signal` cannot be killed: the job moves on and the old handler is cut off from the
job (its later `ctx` calls do nothing), but it keeps running until it ends. Use `ctx.signal` with
`fetch`/`axios` and call `ctx.check()` in your own loops.

## Handler context (`ctx`)

| | |
| --- | --- |
| `ctx.params` | The params given to `start()` |
| `ctx.state` | Your own resume data, saved with the job, eg. `ctx.state.lastId = 42` |
| `ctx.each(items, fn, opts)` | Loop that saves its position after every batch, see below |
| `ctx.progress(done, total)` | Progress for loops you drive yourself |
| `ctx.save()` | Save a checkpoint now |
| `ctx.log(msg)` | Kept with the job, last 200 lines |
| `ctx.check()` | Throws when the job is cancelled, paused, timed out or the worker is stopping. Call it inside your own loops |
| `ctx.signal` | `AbortSignal` for the same, pass it to fetch/axios |

### `ctx.each`

`opts`: `batchSize` (100), `concurrency` (1), `continueOnError` (true), `name` ("default"), `onChange` ("fail").

- The position is saved after every batch. After a restart the loop continues there.
- **The list must be the same, in the same order, after a restart**, because the position is a place in it.
  This is checked (count, first, middle and last item). If it changed the job fails with a clear message,
  or with `onChange: "restart"` the loop starts over. Sort the list, or page through ids.
- One bad item does not stop the loop. It is counted in `job.failures`, the first 100 are kept with their
  index. It is counted when its batch is done, so a batch that runs again is not counted twice.
  An error with `err.retryable = false` fails the whole job. `continueOnError: false` does the same for any error.
- A job with several loops gives each its own `name`, so each keeps its own position.

## Control

| Call | |
| --- | --- |
| `LONGJOBS.get(id)` | One job with params, state and logs |
| `LONGJOBS.list({ status, type })` | Jobs, newest first |
| `LONGJOBS.cancel(id)` | A running job stops at its next `ctx.each` step or `ctx.check()` |
| `LONGJOBS.pause(id)` | Holds a job back. A running one stops at its next step and keeps its checkpoint. It stays paused over restarts |
| `LONGJOBS.unpause(id)` | Lets a paused job continue |
| `LONGJOBS.retry(id)` | Run a failed or cancelled job again from its checkpoint |
| `LONGJOBS.stats()` / `LONGJOBS.health()` / `LONGJOBS.types()` | Counts / the health check / registered types |

Status: `queued`, `running`, `retrying`, `paused`, `completed`, `failed`, `cancelled`.

## Being told

```js
LONGJOBS.events.on("failed", job => notify(`Job ${job.title} failed: ${job.error.message}`));
```

Events: `failed`, `completed`, `cancelled`, each with the job summary. The worker also broadcasts them to
the cluster as `worker.jobs.failed`, `worker.jobs.completed` and `worker.jobs.cancelled` (the payload has
the job and the `nodeID`), so the AppServer can subscribe to them.

## Health

`worker.node.healthCheck` has a `longJobs` check. The worker is `degraded` when a job **failed within the
last hour**, a running job was **silent for 15 minutes**, or a waiting job has **no handler** (a plugin that
did not load). It lists the jobs. `worker.node.stats` has the counts as `longJobs`.

## Restarts and errors

- A job that was running or queued when the worker went down is queued again at start and continues
  from its checkpoint. `job.resumed` counts how often.
- The work done since the last checkpoint can run again, so **make the work per item safe to repeat**.
- A failed attempt is retried with a growing wait (2s up to 60s) until `maxAttempts`. Throw an error with
  `err.retryable = false` to fail at once.
- A crash counts as an attempt. A job that was running during `maxAttempts` worker crashes is not resumed
  again, it is marked `failed`.
- On `SIGINT`/`SIGTERM` the checkpoints are saved and jobs stay `running` on disk, the next start
  resumes them. This does not use up an attempt.
- A job cancelled while the worker went down is cancelled at start. A job whose handler is not
  registered (yet) waits.

## Storage and settings

One JSON file per job in `LONGJOBS_DIR` (default `data/longjobs/`, ignored by git). A job belongs to the
worker with the same `NODE_ID`, which is the one that resumes it. Workers that share a `NODE_ID`
and a directory (pm2 `cluster` with `instances` above 1, or the overlap of a `pm2 reload`) are safe: each one
claims its own slot (`NODE_ID`, `NODE_ID-1`, ...), see [helpers/instance.js](../helpers/instance.js), and a worker that finds the jobs
of a slot nobody holds any more takes them over within 15 seconds. Do not share a directory between machines.

| Variable | Description | Default |
| --- | --- | --- |
| `LONGJOBS_DIR` | Where the job files are kept | `data/longjobs` |
| `LONGJOBS_CONCURRENCY` | Jobs running at the same time on this worker | `2` |
| `LONGJOBS_KEEP_DAYS` | Finished jobs are deleted after this many days | `7` |
| `LONGJOBS_TIMEOUT_MIN` | Default `timeoutMs` for all jobs, in minutes | `0` (none) |
| `LONGJOBS_HEALTH_WINDOW_MIN` | A failed job makes the health check degraded for this long | `60` |
| `LONGJOBS_STALL_MIN` | A running job silent for this long is reported by the health check | `15` |
| `LONGJOBS_BACKOFF_MS` | First wait before a retry, doubled each time | `2000` |

## Monitoring and control from the AppServer

Service `worker.jobs` ([services/worker/jobs.service.js](../services/worker/jobs.service.js)), AppServer
only. Jobs live on one worker, so call with `{ nodeID }`:

```js
ctx.call("worker.jobs.list", { status: "running" }, { nodeID })
```

| Action | Params | |
| --- | --- | --- |
| `list` | `status?`, `type?`, `limit?` (100) | `{ total, jobs }` without params, state and logs |
| `get` | `id` | `{ job }` with params, state and logs |
| `stats` | | Running, queued and per status counts |
| `types` | | Registered types, and which are `remote` |
| `start` | `type`, `params?`, `title?`, `key?`, `priority?`, `timeoutMs?`, `stallMs?` | Only for types registered with `remote: true`, else 403 `JOB_NOT_REMOTE` (404 `JOB_TYPE_NOT_FOUND` for an unknown type) |
| `cancel` | `id` | 409 `JOB_NOT_ACTIVE` if already finished |
| `pause` | `id` | 409 `JOB_NOT_PAUSABLE` unless queued, running or retrying |
| `resume` | `id` | 409 `JOB_NOT_PAUSED` if it is not paused |
| `retry` | `id` | 409 `JOB_NOT_RETRYABLE` unless failed or cancelled |

Unknown id: 404 `JOB_NOT_FOUND`. A type can only be started from the AppServer if its code opted in with
`remote: true`, so a handler is never reachable remotely by accident. Do not put secrets in job params,
`get` returns them and they are saved in the job file. Not to be confused with `worker.node.jobs`, which
lists the requests running right now.
