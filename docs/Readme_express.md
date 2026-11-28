# Running Express apps as Microapp plugins

1. Copy your Express project into `plugins/<id>/` with a `logiks.json` that has:
   `"dependencies": {"express": "^4"}` (plus any other npm packages) and
   `"express": {"entry": "app.js", "public": "public"}`.
2. In `app.js` replace `app.listen(...)` with `module.exports = app`.
3. Use relative URLs or `req.headers["x-forwarded-prefix"]` for links/assets (the app is mounted at `/api/services/<id>`).
4. Available on every request: `req.user` (from `ctx.meta.user`), `req.microapp` (`pluginID`, `base`, `ctx`, `call`, `helper`, `controller`).

Gateway (AppServer) requirement: pass request info to the worker in `onBeforeCall`:

    ctx.meta.$http = { headers: req.headers, query: req.query, ip: req.socket.remoteAddress };

Notes: the app instance is bridge-only (don't also `listen()` it in the same process);
files in `public/` are served by a fast path (Buffer, ETag/304, traversal-safe, max 2 MB by default, larger files fall through to the app);
multipart uploads, WebSockets and SSE are not supported by this bridge.
