# Long jobs

For work that takes minutes or hours (eg. a loop over 100000 records). A long job is saved to disk,
continues from its last checkpoint after a restart, retries on errors and can be monitored.
Helper: [helpers/longjobs.js](../helpers/longjobs.js), global `LONGJOBS`.

For work that must start at a given time, see [Scheduled tasks](Readme_tasks.md). A task can start a long job.

## Using it

Register the handler once at startup (a plugin or controller). Handlers are matched by name because a
function cannot be saved to disk, only the job's type, params and checkpoint are.

```js
LONGJOBS.register("crm.recalculate", async (ctx) => {
    const ids = await loadIds(ctx.params.filter);
    await ctx.each(ids, async (id) => { await recalc(id); }, { batchSize: 200 });
    return { done: true };                       // saved as job.result
}, { maxAttempts: 5 });
```

Start it. This returns at once with the job:

```js
const job = await LONGJOBS.start("crm.recalculate", { filter: "active" }, { title: "Recalculate", key: "recalc-active" });
```

`key` is optional. While a job with that key is active, starting again returns the existing job.

## Handler context (`ctx`)

| | |
| --- | --- |
| `ctx.params` | The params given to `start()` |
| `ctx.state` | Your own resume data, saved with the job, eg. `ctx.state.lastId = 42` |
| `ctx.each(items, fn, opts)` | Loop that saves its position after every batch. `opts`: `batchSize` (100), `concurrency` (1), `continueOnError` (true) |
| `ctx.progress(done, total)` | Progress for loops you drive yourself |
| `ctx.save()` | Save a checkpoint now |
| `ctx.log(msg)` | Kept with the job, last 200 lines |
| `ctx.check()` | Throws when the job is cancelled or the worker is stopping. Call it inside your own loops |
| `ctx.signal` | `AbortSignal` for the same, pass it to fetch/axios |

## Control

| Call | |
| --- | --- |
| `LONGJOBS.get(id)` | One job with params, state and logs |
| `LONGJOBS.list({ status, type })` | Jobs, newest first |
| `LONGJOBS.cancel(id)` | A running job stops at its next `ctx.each` step or `ctx.check()` |
| `LONGJOBS.retry(id)` | Run a failed or cancelled job again from its checkpoint |
| `LONGJOBS.stats()` | Running, queued and per status counts |

Status: `queued`, `running`, `retrying`, `completed`, `failed`, `cancelled`.

## Restarts and errors

- A job that was running or queued when the worker went down is queued again at start and continues
  from its checkpoint (`state.each.cursor` for `ctx.each`). `job.resumed` counts how often.
- The work done since the last checkpoint can run again, so **make the work per item safe to repeat**.
- A failed attempt is retried with a growing wait (2s up to 60s) until `maxAttempts` (default 3).
  Throw an error with `err.retryable = false` to fail at once.
- In `ctx.each` one bad item does not stop the loop. It is counted in `job.failures` and the first 100
  are kept with their index. Pass `continueOnError: false` to stop on the first one.
- On `SIGINT`/`SIGTERM` the checkpoints are flushed and jobs stay `running` on disk, the next start
  resumes them. This does not use up a retry attempt.
- A job whose handler is not registered (yet) waits.

## Storage and settings

One JSON file per job in `LONGJOBS_DIR` (default `data/longjobs/`, ignored by git). A job belongs to the
worker with the same `NODE_ID`, which is the one that resumes it. **Do not share a directory between
workers with the same `NODE_ID`**, both would resume the same jobs.

| Variable | Description | Default |
| --- | --- | --- |
| `LONGJOBS_DIR` | Where the job files are kept | `data/longjobs` |
| `LONGJOBS_CONCURRENCY` | Jobs running at the same time on this worker | `2` |
| `LONGJOBS_KEEP_DAYS` | Finished jobs are deleted after this many days | `7` |

## Monitoring from the AppServer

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
| `cancel` | `id` | 409 `JOB_NOT_ACTIVE` if already finished |
| `retry` | `id` | 409 `JOB_NOT_RETRYABLE` unless failed or cancelled |

Unknown id: 404 `JOB_NOT_FOUND`. Do not put secrets in job params, `get` returns them and they are
saved in the job file. Not to be confused with `worker.node.jobs`, which lists the requests running right now.
