# Scheduled tasks

For work that runs at a time, on an interval or on a cron schedule. The schedule is saved to disk and
survives restarts, runs are retried on errors and every run is recorded.
Helper: [helpers/tasks.js](../helpers/tasks.js), global `TASKS`.

For one long piece of work (eg. 100000 records), use [Long jobs](Readme_longjobs.md). A task can start one.

## When it runs

Give exactly one:

| | |
| --- | --- |
| `cron: "*/15 * * * *"` | 5 fields: minute hour day-of-month month day-of-week. Lists, ranges and steps work. When both day fields are set, either matching is enough, like standard cron |
| `every: "30m"` | `"45s"`, `"30m"`, `"2h"`, `"1d"` or milliseconds, at least 1 second |
| `at: "2026-12-31T23:00:00Z"` | Once. A finished one-time task is removed after 7 days |

Cron runs in the local time of the worker, or in the zone given as `tz: "Asia/Kolkata"`. Daylight saving
is handled: a time the clock skips (02:30 when it jumps from 02:00 to 03:00) runs right after the gap, and a
time that happens twice runs once.

## Using it

Register the code once at startup (a plugin or controller). The options are the defaults of every task using it:

```js
TASKS.register("reports.daily", async (ctx) => {
    await buildReport(ctx.params.team, { signal: ctx.signal });
}, { maxAttempts: 3, timeoutMs: 10 * 60_000 });
```

Then schedule it, from code:

```js
TASKS.schedule({ name: "daily-report-sales", handler: "reports.daily", cron: "0 6 * * *", tz: "Asia/Kolkata", params: { team: "sales" } });
```

or in the `tasks` list of [logiks.json](../logiks.json), with no code. A **plugin** can do the same in its own
`logiks.json`; its tasks are named `<plugin>:<name>`.

```json
"tasks": [
    { "name": "daily-report-sales", "handler": "reports.daily", "cron": "0 6 * * *", "params": { "team": "sales" } }
]
```

Tasks from `logiks.json` files follow those files at every start: added and changed entries are applied,
removed entries are removed. Tasks scheduled from code stay until `TASKS.unschedule(name)`. Changing a
task that is running right now updates it in place and keeps the record of that run.

## Task fields

| Field | | Default |
| --- | --- | --- |
| `name` | Unique name | required |
| `handler` | Name given to `TASKS.register` | required, unless `longjob` |
| `longjob` | A `LONGJOBS` type to start instead of a handler. The task name is the job key, so a new run is skipped while the last job is still going | |
| `params` | Passed to the handler as `ctx.params` | `{}` |
| `tz` | Time zone of a `cron` | worker's |
| `maxAttempts` | Tries per run, with a growing wait (2s up to 60s) | `3` |
| `timeoutMs` | A run taking longer fails and is retried. `0` for none | `300000` |
| `catchup` | `"once"` runs a missed run one time now, `"skip"` waits for the next planned time | `"once"` |
| `pauseAfter` | Disable the task after this many failed runs in a row. `0` for never | `0` |
| `singleton` | With several workers holding the task, only one runs it each time. Needs Redis, see below | `false` |
| `enabled` | `false` keeps it saved but not running | `true` |
| `remote` | `register()` only. `true` lets the AppServer schedule this handler | `false` |

Handler context: `ctx.name`, `ctx.params`, `ctx.attempt`, `ctx.scheduledFor`, `ctx.signal`, `ctx.log(msg)`.
**Every attempt has its own `ctx.signal`.** It is aborted when that attempt times out, when the worker stops
and when the task is removed, so a handler that watches it stops before the next attempt starts. A handler
that ignores the signal cannot be killed and may still be running when the retry begins.

## Control

| Call | |
| --- | --- |
| `TASKS.list()` / `TASKS.get(name)` | Tasks, or one with params and its last 20 runs |
| `TASKS.runNow(name)` | Run now besides the schedule. Returns at once |
| `TASKS.enable(name)` / `TASKS.disable(name)` | Enable also clears the failure count |
| `TASKS.unschedule(name)` | Remove a task |
| `TASKS.nextRun({ cron, tz })` | Next time of a schedule, to check an expression before saving it |
| `TASKS.health()` / `TASKS.handlers()` | The health check / registered handlers |

## Being told

```js
TASKS.events.on("failed", i => notify(`Task ${i.task} failed: ${i.error}`));
```

Events: `failed` (a run failed after all attempts) and `paused` (`pauseAfter` disabled it). The worker also
broadcasts them to the cluster as `worker.tasks.failed` and `worker.tasks.paused` (with the `nodeID`).

## Health

`worker.node.healthCheck` has a `tasks` check. The worker is `degraded` when an enabled task's last run
**failed**, a task **paused itself** from failures, a task is **more than a minute late**, or a task's
**handler is missing** (a mistyped name or a plugin that did not load). It lists them.

## Restarts and errors

- A run missed while the worker was down is handled by `catchup`. An overdue `at` task always runs.
- If the worker went down in the middle of a run, the run is recorded as `interrupted` and `catchup`
  decides if it runs again. **Handlers can run again after a crash, make them safe to repeat.**
- A failed attempt is retried until `maxAttempts`. Throw an error with `err.retryable = false` to fail at once.
- A run still going when the next one is due makes the new one be skipped (recorded as `skipped`). Two
  runs of a task on one worker never overlap.
- A task paused by `pauseAfter` is enabled again at the next restart, or with `enable`.
- A task whose handler is not registered yet waits and is checked again every few seconds. The health
  check reports it, so a mistyped name does not go unnoticed.
- An unreadable tasks file is kept as `<NODE_ID>.json.corrupt-<time>` and the worker starts empty.

## Several workers

**Every worker runs the tasks it holds.** If the same `logiks.json` is on three workers, its tasks run three
times. For a task that must run once across the cluster set `singleton: true`. The workers then try to
write the same key in Redis and only the one that gets it runs:

- A cron task has one key per planned time. An `every` task has one key that lasts 80% of the interval (at
  least 1 second), as the workers do not tick at the same moment. An `at` task has one key.
- Redis is found in `TASKS_LOCK_REDIS`, else from `TRANSPORTER` when that is a `redis://` address. Without
  Redis the task runs on every worker, and an error is logged.
- If Redis cannot be reached when a run is due, the task **runs anyway**: a missed run is judged worse than a double one.
- The lock covers starting, not the run. It does not stop a long run on one worker from overlapping the next
  planned run that another worker claims. Use `longjob` with a key for work that long.
- Manual `runNow` ignores the lock.

## Storage and settings

One file per worker, `<TASKS_DIR>/<NODE_ID>.json` (`<NODE_ID>-1.json` and so on for the other workers that share the `NODE_ID`, a running worker takes over the file of one that stopped, tasks it already has by name stay as they are) (default `data/tasks/`, ignored by git).

| Variable | Description | Default |
| --- | --- | --- |
| `TASKS_DIR` | Where the task file is kept | `data/tasks` |
| `TASKS_LOCK_REDIS` | Redis address for `singleton` tasks | the `TRANSPORTER`, if it is Redis |
| `TASKS_BACKOFF_MS` | First wait before a retry, doubled each time | `2000` |

## Monitoring and control from the AppServer

Service `worker.tasks` ([services/worker/tasks.service.js](../services/worker/tasks.service.js)), AppServer
only. Call with `{ nodeID }` to ask one worker:

```js
ctx.call("worker.tasks.list", {}, { nodeID })
```

| Action | Params | |
| --- | --- | --- |
| `list` | `enabled?` | `{ total, tasks }` without params and history |
| `get` | `name` | `{ task }` with params and history |
| `handlers` | | Handlers and long job types, and which are `remote` |
| `schedule` | `name`, `handler` or `longjob`, one of `cron`/`every`/`at`, and the task fields | Only for handlers (or job types) with `remote: true`, else 403 `TASK_HANDLER_NOT_REMOTE`. 409 `TASK_NOT_REMOTE` for a name that belongs to `logiks.json` or code. 422 `TASK_INVALID` for a bad schedule |
| `unschedule` | `name` | Only tasks scheduled through `schedule`, else 409 `TASK_NOT_REMOTE` |
| `runNow` | `name` | 409 `TASK_ALREADY_RUNNING` if it is running. Returns at once, the result shows in `get` |
| `enable` | `name` | Also revives a task that paused itself |
| `disable` | `name` | A task from `logiks.json` is enabled again at the next restart. Set `"enabled": false` in the file to keep it off |

Unknown name: 404 `TASK_NOT_FOUND`. The AppServer can only schedule handlers whose code opted in with
`remote: true`, and only change tasks it created itself.
