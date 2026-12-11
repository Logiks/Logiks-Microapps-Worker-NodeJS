# Logiks Microapp Worker

A **Microapp Worker** is an independent, containerisable Node.js service that bundles everything needed to deliver a fully functional application once it connects to a properly configured **MicroAppServer**. Workers can be hot‑plugged into and removed from the AppServer at runtime, enabling rapid development and deployment of services **without restarting the full service stack**.

Each worker exposes a `plugins/` folder where plugins (microapps) are dropped in and hot‑loaded into the running process. This decouples the enterprise platform from individual development requirements — teams can ship features as self‑contained plugins.

## How It Works

The worker is built on [Moleculer](https://moleculer.services/) and joins the cluster over a shared transporter (Redis, NATS, etc.). On boot it:

1. **Loads helpers and controllers** from [helpers/](helpers/) and [controllers/](controllers/) into the global scope.
2. **Starts a Plugin broker** ([helpers/boostrap.js](helpers/boostrap.js)) using `nodeID = worker-<NODE_ID>-<host>-<pid>`, and loads local services from [services/](services/).
3. **Catalogs and activates plugins** ([helpers/plugins.js](helpers/plugins.js)) — reads each plugin's `logiks.json`, optionally installs plugin dependencies, registers routes/actions, and exposes source/www endpoints.
4. **Resumes long jobs and scheduled tasks** left from the last run ([long jobs](docs/Readme_longjobs.md), [tasks](docs/Readme_tasks.md)), once the plugins have registered their handlers.
5. **Registers with the main broker** by calling `system.registerWorker` (authenticated with `CLUSTER_TOKEN`), then sends a heartbeat every 10s via `system.workerHeartbeat`.
6. **Handles lifecycle events** — auto re‑registers on transporter reconnect and performs a graceful drain (`system.drainWorker`) on `SIGINT`/`SIGTERM` for safe rolling restarts.

Workers support **blue/green deployment** via the `WORKER_COLOR` flag, so traffic can be shifted between worker colors without downtime.

## Prerequisites

- **Node.js** 18+ and npm
- A running **transporter** reachable by both the worker and the AppServer — e.g. Redis (`redis://127.0.0.1:6379`) or NATS (`nats://localhost:4222`)
- A running **MicroAppServer** configured with the same transporter and serializer and a matching `CLUSTER_TOKEN`
- *(optional)* [PM2](https://pm2.keymetrics.io/) for production process management

## Getting Started

### Installation

```bash
git clone git@github.com:Logiks/Logiks-Microapps-Boilerplate-NodeJS.git
cd Logiks-Microapps-Boilerplate-NodeJS/
npm install
```

### Configuration

Copy the sample environment file and edit it so the worker points at the **same transporter and serializer** the MicroAppServer is connected, using the **same `CLUSTER_TOKEN`**:

```bash
cp env_sample .env
```

| Variable | Description | Example |
| --- | --- | --- |
| `TRANSPORTER` | Connection string for the cluster transporter. Must match the AppServer. | `redis://127.0.0.1:6379` |
| `TRANSPORTER_SERIALIZER` | Connection payload serializer for the transporter. Must match the AppServer. (`json`, `notepack`, `msgpack`) | json |
| `NODE_ID` | Identifier for this worker; combined with host and pid to form the `nodeID`. | `demo1223` |
| `CLUSTER_TOKEN` | Shared secret used to authenticate this worker with the main broker. | `super-secret-cluster-token` |
| `PLUGIN_LOG_LEVEL` | Plugin log level (`error`, `warn`, `info`, `debug`, `trace`). | `error` |
| `ENABLE_DBMIGRATION` | When `true`, runs plugin DB migrations after connecting. | `false` |
| `ENABLE_PLUGINS_INSTALL_DEPS` | When `true`, installs each plugin's declared npm dependencies on boot. | `true` |
| `ENABLE_FILE_EDIT` | When `true`, the AppServer can add, change and delete plugin, asset and www files on this worker through `worker.files`. | `false` |
| `LONGJOBS_DIR` | *(optional)* Where [long job](docs/Readme_longjobs.md) files are kept. | `data/longjobs` |
| `LONGJOBS_CONCURRENCY` | *(optional)* Long jobs running at the same time on this worker. | `2` |
| `LONGJOBS_KEEP_DAYS` | *(optional)* Finished long jobs are deleted after this many days. | `7` |
| `LONGJOBS_TIMEOUT_MIN` | *(optional)* Default time limit of one long job attempt, in minutes. | none |
| `LONGJOBS_HEALTH_WINDOW_MIN` | *(optional)* How long a failed long job keeps the health check degraded. | `60` |
| `LONGJOBS_STALL_MIN` | *(optional)* A running long job silent this long is reported by the health check. | `15` |
| `TASKS_DIR` | *(optional)* Where the [scheduled tasks](docs/Readme_tasks.md) file is kept. | `data/tasks` |
| `TASKS_LOCK_REDIS` | *(optional)* Redis address for `singleton` tasks. Defaults to the `TRANSPORTER` when that is Redis. | |
| `PLUGINS_WATCH` | *(optional)* When `true`, saving a plugin's server files (`api.js`, `routes.json`, `logiks.json`, `menus/`) reloads that plugin without a restart. For development, not for production. | `false` |
| `WORKER_ROOT` | *(optional, for tests)* A folder holding its own `plugins/` and `data/`, used instead of this repository's. | this folder |
| `NAMESPACE` | *(optional)* Plugin namespace. Defaults to `default`. | `default` |
| `WORKER_COLOR` | *(optional)* Blue/green deployment color. Defaults to `blue`. | `blue` |

### Running

Development:

```bash
npm start
```

Tests (Node's built-in runner, no extra packages). They include a run of the whole worker next to a stand-in AppServer on one in-process transporter ([test/cluster.test.js](test/cluster.test.js)), and the lock of singleton tasks against a small fake Redis server with the real `ioredis` client:

```bash
npm test
```

Production (via PM2 — see [ecosystem.config.js](ecosystem.config.js)):

```bash
npm run deploy              # npm install && pm2 reload ecosystem.config.js
npm run deploy_production   # same, with --env production
```

## Project Structure

```
.
├── index.js              # Entry point — loads helpers/controllers, starts broker, loads plugins
├── logiks.json           # Worker app manifest (name, version, policies, dependencies)
├── ecosystem.config.js   # PM2 process configuration
├── env_sample            # Sample environment configuration
├── helpers/              # Globally available helpers (boostrap, plugins, baseapp, commons, jitcompiler, longjobs, tasks)
├── controllers/          # Controllers auto-loaded and initialized at boot
├── services/             # Local Moleculer services (*.service.js), including the worker.* control services (node, files, plugins, dev, jobs, tasks)
├── docs/                 # Guides: plugins, Express bridge, long jobs, scheduled tasks
├── scripts/              # new-plugin.js: makes a starter plugin
├── test/                 # npm test
├── data/                 # Runtime data (long jobs, scheduled tasks), not in git
├── plugins/              # Hot-loaded microapps (each with its own logiks.json)
└── www/                  # Static assets
```

## Long jobs and scheduled tasks

- **[Long jobs](docs/Readme_longjobs.md)** (`LONGJOBS`) — long loops such as processing 100000 records. Saved to disk, continue from the last checkpoint after a restart, retried on errors, with time limits, pause and priorities. Monitored and controlled through `worker.jobs`.
- **[Scheduled tasks](docs/Readme_tasks.md)** (`TASKS`) — run at a time, on an interval or by cron (with time zones), planned in the `logiks.json` of the worker or a plugin, or from code. Survive restarts, retried on errors, optionally run on one worker only. Monitored and controlled through `worker.tasks`.

Both are part of `worker.node.healthCheck`, and broadcast `worker.jobs.failed`, `worker.tasks.failed` and similar events to the cluster so the AppServer can alert on them.

## Events of the worker

`worker.events.list` (AppServer only, call with `{ nodeID }` for one worker) gives what happened on this worker, newest first. It is saved, so it survives restarts, and keeps the last 1000.

| Type | Level | When |
| --- | --- | --- |
| `jobs.failed` / `jobs.completed` / `jobs.cancelled` | error / info / info | A [long job](docs/Readme_longjobs.md) finished |
| `tasks.failed` / `tasks.paused` | error / warn | A [scheduled task](docs/Readme_tasks.md) failed all its attempts, or paused itself |
| `worker.started` | info | The worker finished starting |

Params, all optional: `type` (`"jobs"` gives every `jobs.*`), `level`, `afterId`, `since` (ms), `limit` (100, max 1000). The answer is `{ total, lastId, events }`. To follow the worker, remember `lastId` and ask with `afterId: lastId` next time. Each event has `id`, `at`, `type`, `level`, `subject` (job title or task name) and, where there is one, `message`, `attempts`. Code can add its own with `EVENTLOG.record(type, data, level)`.

Settings: `EVENTLOG_DIR` (default `data/events`), `EVENTLOG_MAX` (default `1000`).

## Plugins

> **Building a plugin? Start with [docs/Readme_plugins.md](docs/Readme_plugins.md)**, a complete guide with a working example. `npm run new-plugin -- <name>` makes a working starter plugin.

Each subfolder of [plugins/](plugins/) is a microapp. A plugin is recognised only if it contains a `logiks.json` config file. Folders prefixed with `z_`, `x_`, `temp_` (and `node_modules`) are skipped.

A typical plugin contains:

| File / Folder | Purpose |
| --- | --- |
| `logiks.json` | Plugin manifest — name, policies, and npm `dependencies` to install. |
| `routes.json` | Declares HTTP routes mapped to controller methods (`CONTROLLER.method`) or static data. |
| `api.js` | Plugin controller — exported functions callable from routes and across the cluster. |
| `www/` | Static files served via the plugin's `www` endpoint. |
| `forms/`, `pages/`, `dashboards/`, `reports/`, `menus/`, `dbschema/`, `i18n/` | Plugin resources, exposed through the generated `source` endpoint. |
| `api/` | Other helper files and required js files to be included into `api.js` |

Routes declared in `routes.json` are registered under `/api/services/<plugin>/<path>`. Example:

```json
{
  "enabled": true,
  "routes": {
    "/": { "method": "POST", "data": "PROFILE.test1", "format": "json" },
    "/:actionid": { "method": "GET", "data": "PROFILE.test2", "format": "json" }
  }
}
```

When `ENABLE_PLUGINS_INSTALL_DEPS=true`, dependencies declared across all plugins' `logiks.json` files are aggregated and installed into `plugins/` on boot, so each plugin can use any npm package it needs.

## License

See [LICENSE](LICENSE).
