# Scheduled tasks

For work that runs at a time, on an interval or on a cron schedule. The schedule is saved to disk and
survives restarts, runs are retried on errors and every run is recorded.
Helper: [helpers/tasks.js](../helpers/tasks.js), global `TASKS`.

For one long piece of work (eg. 100000 records), use [Long jobs](Readme_longjobs.md). A task can start one.

## When it runs

Give exactly one, in the local time of the worker:

| | |
| --- | --- |
| `cron: "*/15 * * * *"` | 5 fields: minute hour day-of-month month day-of-week. Lists, ranges and steps work. When both day fields are set, either matching is enough, like standard cron |
| `every: "30m"` | `"45s"`, `"30m"`, `"2h"`, `"1d"` or milliseconds, at least 1 second |
| `at: "2026-12-31T23:00:00Z"` | Once. A finished one-time task is removed after 7 days |

## Using it

Register the code once at startup (a plugin or controller):

```js
TASKS.register("reports.daily", async (ctx) => {
    await buildReport(ctx.params.team, { signal: ctx.signal });
}, { maxAttempts: 3, timeoutMs: 10 * 60_000 });
```

Then schedule it, from code:

```js
TASKS.schedule({ name: "daily-report-sales", handler: "reports.daily", cron: "0 6 * * *", params: { team: "sales" } });
```

or in the worker's [logiks.json](../logiks.json), with no code:

```json
"tasks": [
    { "name": "daily-report-sales", "handler": "reports.daily", "cron": "0 6 * * *", "params": { "team": "sales" } }
]
```

Tasks from `logiks.json` follow the file at every start: added and changed entries are applied, removed
entries are removed. Tasks scheduled from code stay until `TASKS.unschedule(name)`.

## Task fields

| Field | | Default |
| --- | --- | --- |
| `name` | Unique name | required |
| `handler` | Name given to `TASKS.register` | required, unless `longjob` |
| `longjob` | A `LONGJOBS` type to start instead of a handler. The task name is the job key, so a new run is skipped while the last job is still going | |
| `params` | Passed to the handler as `ctx.params` | `{}` |
| `maxAttempts` | Tries per run, with a growing wait (2s up to 60s) | `3` |
| `timeoutMs` | A run taking longer fails and is retried. `0` for none | `300000` |
| `catchup` | `"once"` runs a missed run one time now, `"skip"` waits for the next planned time | `"once"` |
| `pauseAfter` | Disable the task after this many failed runs in a row. `0` for never | `0` |
| `enabled` | `false` keeps it saved but not running | `true` |

Handler context: `ctx.name`, `ctx.params`, `ctx.attempt`, `ctx.scheduledFor`, `ctx.signal` (aborted on
shutdown and when the task is removed), `ctx.log(msg)`. A timeout does not kill the handler, watch
`ctx.signal` so it can stop.

## Control

| Call | |
| --- | --- |
| `TASKS.list()` / `TASKS.get(name)` | Tasks, or one with params and its last 20 runs |
| `TASKS.runNow(name)` | Run now besides the schedule. Returns at once |
| `TASKS.enable(name)` / `TASKS.disable(name)` | Enable also clears the failure count |
| `TASKS.unschedule(name)` | Remove a task |
| `TASKS.nextRun({ cron })` | Next time of a schedule, to check an expression before saving it |

## Restarts and errors

- A run missed while the worker was down is handled by `catchup`. An overdue `at` task always runs.
- If the worker went down in the middle of a run, the run is recorded as `interrupted` and `catchup`
  decides if it runs again. **Handlers can run again after a crash, make them safe to repeat.**
- A failed attempt is retried until `maxAttempts`. Throw an error with `err.retryable = false` to fail at once.
- A run still going when the next one is due makes the new one be skipped (recorded as `skipped`). Two
  runs of a task never overlap.
- A task whose handler is not registered yet waits and is checked again every few seconds. A mistyped
  handler name therefore does not fail, it waits.

## Storage

One file per worker, `<TASKS_DIR>/<NODE_ID>.json` (default `data/tasks/`, ignored by git).

| Variable | Description | Default |
| --- | --- | --- |
| `TASKS_DIR` | Where the task file is kept | `data/tasks` |

**Every worker runs the tasks it holds.** If the same `logiks.json` is on three workers, its tasks run
three times, once on each. A task that must run once across the cluster needs a lock, which is not built in.

## Monitoring from the AppServer

Service `worker.tasks` ([services/worker/tasks.service.js](../services/worker/tasks.service.js)), AppServer
only. Call with `{ nodeID }` to ask one worker:

```js
ctx.call("worker.tasks.list", {}, { nodeID })
```

| Action | Params | |
| --- | --- | --- |
| `list` | `enabled?` | `{ total, tasks }` without params and history |
| `get` | `name` | `{ task }` with params and history |
| `runNow` | `name` | 409 `TASK_ALREADY_RUNNING` if it is running. Returns at once, the result shows in `get` |
| `enable` | `name` | Also revives a task that paused itself |
| `disable` | `name` | A task from `logiks.json` is enabled again at the next restart. Set `"enabled": false` in the file to keep it off |

Unknown name: 404 `TASK_NOT_FOUND`. There is no remote create or delete.
