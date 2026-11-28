// A plain Express app. The only change from standalone: export it instead of calling listen().
const express = require("express");
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// X-Forwarded-Prefix is set by the Logiks bridge (standard header, works behind any proxy)
app.use((req, res, next) => {
    res.locals.base = req.headers["x-forwarded-prefix"] || "";
    next();
});

app.get("/", (req, res) => {
    res.send(`<!doctype html><html><head>
      <link rel="stylesheet" href="${res.locals.base}/css/app.css"></head>
      <body><h1>Express inside Logiks</h1>
      <p>user: ${req.user ? req.user.name : "anonymous"}</p>
      <a href="${res.locals.base}/api/hello?name=BKM">hello</a></body></html>`);
});

app.get("/api/hello", (req, res) => res.json({ hello: req.query.name || "world", base: res.locals.base }));
app.post("/api/echo", (req, res) => res.status(201).json({ got: req.body }));
app.post("/form", (req, res) => res.json({ form: req.body }));
app.get("/redirect", (req, res) => res.redirect(res.locals.base + "/api/hello"));
app.get("/cookie", (req, res) => { res.cookie("sid", "abc", { httpOnly: true }); res.json({ ok: true }); });
app.get("/boom", (req, res, next) => next(new Error("boom")));
app.get("/ctx", async (req, res) => res.json({ plugin: req.microapp.pluginID, hasCall: typeof req.microapp.call }));

module.exports = app;
