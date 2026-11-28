/*
 * Express Bridge
 *
 * Lets an unmodified Express app run inside a Logiks Microapp plugin.
 * The worker has no HTTP server: requests arrive from the AppServer gateway as Moleculer
 * actions. This helper turns each action call into a simulated HTTP request
 * (via light-my-request), runs it through the plugin's Express app, and maps the
 * response back to the gateway (status, headers, body) using moleculer-web's ctx.meta.$* fields.
 *
 * Plugin opt-in (plugins/<id>/logiks.json):
 *   "express": {
 *       "entry": "app.js",              // file exporting the Express app (module.exports = app)
 *       "public": "public",             // optional static folder, served before the app (fast path)
 *       "maxStaticBytes": 2097152,      // larger files fall through to the app
 *       "cacheControl": "public, max-age=300",
 *       "methods": ["GET","POST","PUT","PATCH","DELETE"],
 *       "authenticate": false           // optional: true => 401 unless the gateway supplied a user
 *   }
 *
 * Gateway contract (recommended, see Readme_express.md): set ctx.meta.$http in onBeforeCall
 *   ctx.meta.$http = { headers: req.headers, url: req.originalUrl, query: req.$params-ish, ip: ... }
 * Without it the bridge falls back to ctx.meta.$requestHeaders / params.$req and merged params.
 *
 * @author : Logiks Team
 */

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const DEFAULT_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const HOP_HEADERS = ["content-length", "transfer-encoding", "connection", "keep-alive", "date"];
const WILDCARD_KEYS = ["0", "path", "$req", "$res"];

let inject = null;
let mime = null;

function lib() {
    if (!inject) inject = require("light-my-request");
    if (!mime) mime = require("mime-types");
}

module.exports = {

    initialize: function () {},

    /**
     * Build Moleculer actions for an express plugin.
     * Returns an object of actions to merge into the plugin's service schema.
     */
    buildActions: function (pluginID, conf, pluginDir) {
        lib();

        conf = Object.assign({
            entry: "app.js",
            public: "public",
            maxStaticBytes: 2 * 1024 * 1024,
            cacheControl: "public, max-age=300",
            methods: DEFAULT_METHODS,
            authenticate: false
        }, conf || {});

        const entryFile = path.resolve(pluginDir, conf.entry);
        if (!fs.existsSync(entryFile)) {
            throw new Error(`Express entry not found for plugin ${pluginID}: ${conf.entry}`);
        }
        const loaded = require(entryFile);
        const app = (typeof loaded === "function") ? loaded : (loaded && loaded.app);
        if (typeof app !== "function") {
            throw new Error(`Express entry for ${pluginID} must export the app (module.exports = app)`);
        }

        prepareExpress(app);

        const publicDir = conf.public ? path.resolve(pluginDir, conf.public) : null;
        const basePath = `/api/services/${pluginID}`;

        const handler = async function (ctx, method) {
            return handleRequest(ctx, method, { pluginID, app, conf, publicDir, basePath });
        };

        const actions = {};
        conf.methods.forEach(function (m) {
            const method = m.toUpperCase();
            // plugin root and everything below it. path-to-regexp v8 syntax (moleculer-web 0.11):
            // "{/*path}" is an optional wildcard, so one action covers /<plugin> and /<plugin>/a/b/c
            actions[`express_${method}`] = {
                rest: { method, fullPath: `${basePath}{/*path}` },
                async handler(ctx) { return handler(ctx, method); }
            };
        });
        return actions;
    }
};

async function handleRequest(ctx, method, env) {
    const { app, conf, publicDir, basePath, pluginID } = env;

    const http = (ctx.meta && ctx.meta.$http) || {};
    const params = ctx.params || {};

    const headers = lowerKeys(
        http.headers || (ctx.meta && ctx.meta.$requestHeaders) || (params.$req && params.$req.headers) || {}
    );

    //Sub path under the plugin
    let sub = params["0"] != null ? params["0"] : (params.path != null ? params.path : "");
    if (Array.isArray(sub)) sub = sub.join("/");
    sub = String(sub).replace(/^\/+/, "");

    //Split merged params into query/body
    const rest = {};
    Object.keys(params).forEach(k => { if (WILDCARD_KEYS.indexOf(k) < 0) rest[k] = params[k]; });

    let query = http.query || null;
    let body = undefined;
    if (method === "GET" || method === "HEAD") {
        if (!query) query = rest;
    } else {
        body = rest;
        if (!query) query = {};
    }

    //Fast path for static files
    if (method === "GET" && publicDir && sub.length > 0) {
        const hit = serveStatic(ctx, publicDir, sub, headers, conf);
        if (hit !== false) return hit;
    }

    //Build injected request
    const user = (ctx.meta && (ctx.meta.user || ctx.meta.$user)) || null;
    if (conf.authenticate && !user) {
        ctx.meta.$statusCode = 401;
        ctx.meta.$responseType = "application/json";
        return Buffer.from(JSON.stringify({ status: "error", message: "Unauthorized" }));
    }

    const reqHeaders = Object.assign({}, headers);
    reqHeaders["x-forwarded-prefix"] = basePath;
    delete reqHeaders["content-length"];

    const opts = {
        method,
        url: "/" + sub,
        query,
        headers: reqHeaders,
        remoteAddress: http.ip || undefined
    };
    if (body !== undefined) {
        const ct = String(reqHeaders["content-type"] || "");
        if (ct.indexOf("application/x-www-form-urlencoded") === 0) {
            opts.payload = new URLSearchParams(flatten(body)).toString();
        } else {
            opts.payload = JSON.stringify(body);
            reqHeaders["content-type"] = "application/json";
        }
    }

    const microapp = {
        pluginID,
        base: basePath,
        ctx,
        user,
        call: (typeof _call === "function") ? _call : undefined,
        helper: (typeof _helper === "function") ? _helper : undefined,
        controller: (typeof _controller === "function") ? _controller : undefined
    };

    const res = await inject(function (req, res) {
        req.user = user;
        req.microapp = microapp;
        res.locals = res.locals || {};
        app(req, res);
    }, opts);

    return mapResponse(ctx, res);
}

function mapResponse(ctx, res) {
    ctx.meta.$statusCode = res.statusCode;

    const out = {};
    Object.keys(res.headers).forEach(function (k) {
        const key = k.toLowerCase();
        if (HOP_HEADERS.indexOf(key) >= 0) return;
        if (key === "content-type") return;
        out[canonical(key)] = res.headers[k];
    });

    const ctype = res.headers["content-type"];
    if (ctype) ctx.meta.$responseType = ctype;
    if (Object.keys(out).length) ctx.meta.$responseHeaders = out;
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        ctx.meta.$location = res.headers.location;
    }

    return res.rawPayload;
}

function serveStatic(ctx, publicDir, sub, reqHeaders, conf) {
    let rel;
    try { rel = decodeURIComponent(sub); } catch (e) { return false; }
    if (rel.indexOf("\0") >= 0) return false;

    const file = path.resolve(publicDir, rel);
    //path traversal guard
    if (file !== publicDir && file.indexOf(publicDir + path.sep) !== 0) return false;

    let st;
    try { st = fs.statSync(file); } catch (e) { return false; }
    if (!st.isFile() || st.size > conf.maxStaticBytes) return false;

    const etag = 'W/"' + crypto.createHash("md5").update(`${st.size}-${st.mtimeMs}`).digest("hex") + '"';
    const headers = {
        "ETag": etag,
        "Last-Modified": st.mtime.toUTCString(),
        "Cache-Control": conf.cacheControl
    };
    ctx.meta.$responseHeaders = headers;
    ctx.meta.$responseType = mime.lookup(file) || "application/octet-stream";

    if (reqHeaders["if-none-match"] === etag) {
        ctx.meta.$statusCode = 304;
        return Buffer.alloc(0);
    }
    ctx.meta.$statusCode = 200;
    return fs.readFileSync(file);
}

/*
 * light-my-request only auto-detects Express when the app itself is passed to inject().
 * We pass a wrapper (to attach req.user / req.microapp), so do the same prototype re-link once here.
 * Consequence: this app instance is bridge-only; do not also app.listen() it in the same process.
 */
function prepareExpress(app) {
    if (app.__logiksBridged) return;
    if (app.request && app.request.app === app) {
        const Request = require("light-my-request/lib/request");
        const Response = require("light-my-request/lib/response");
        Object.setPrototypeOf(Object.getPrototypeOf(app.request), Request.prototype);
        Object.setPrototypeOf(Object.getPrototypeOf(app.response), Response.prototype);
    }
    app.__logiksBridged = true;
}

function lowerKeys(obj) {
    const o = {};
    Object.keys(obj || {}).forEach(k => { o[k.toLowerCase()] = obj[k]; });
    return o;
}

function canonical(h) {
    return h.split("-").map(p => p.charAt(0).toUpperCase() + p.slice(1)).join("-");
}

function flatten(obj) {
    const o = {};
    Object.keys(obj).forEach(k => { o[k] = (typeof obj[k] === "object") ? JSON.stringify(obj[k]) : String(obj[k]); });
    return o;
}
