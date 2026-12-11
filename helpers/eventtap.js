//Sees every event fired on this worker (a Moleculer middleware) and sends it to the AppServer, which writes
//it to log_sysevents. See api/helpers/eventtap.js of the AppServer for what is recorded and how to switch it on:
//ENABLE_EVENT_LOG=true and EVENT_LOG_EXCLUDE in the .env of the worker as well.

"use strict";

const FLUSH_MS = 2000;
const MAX_BUFFER = 5000;
const PER_SEND = 500;

let broker = null;
let buffer = [];

const enabled = () => process.env.ENABLE_EVENT_LOG === "true";

function excluded(name) {
    if (name.startsWith("$") || name === "logs.event") return true;

    const list = process.env.EVENT_LOG_EXCLUDE ?? "logs.*,system.request_completed";
    return list.split(",").map(p => p.trim()).filter(Boolean).some(pattern =>
        new RegExp("^" + pattern.split("*").map(s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(name));
}

//Keys whose value is always hidden: passwords, keys, tokens, and personal data
const HIDDEN_KEY = /pass(word|wd)?$|pwd|token|secret|authorization|cookie|api[-_]?key|private[-_]?key|otp|cvv|card|e-?mail|phone|mobile|msisdn|ssn|aadhaar|passport|dob|birth|address|first[-_]?name|last[-_]?name|full[-_]?name|surname|iban|account[-_]?(no|number)|pan[-_]?(no|number|card)/i;

//Personal data and secrets inside any text value
const TEXT_PATTERNS = [
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
    [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "[token]"],
    [/\bBearer\s+[\w.~+\/-]+=*/gi, "Bearer ***"],
    // 40 or more letters and digits in a row, with at least one of each (a plain long word or a path is not a token)
    [/\b[A-Za-z0-9+_-]{40,}={0,2}/g, found => (/\d/.test(found) && /[A-Za-z]/.test(found) ? "[token]" : found)],
    [/\b[6-9]\d{9}\b/g, "[phone]"],
    [/\b\d{3}-\d{2}-\d{4}\b/g, "[id]"],
    [/\b\d{4} \d{4} \d{4}\b/g, "[id]"],
    [/\+\d[\d\s().-]{8,}\d|\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "[phone]"]
];

//Card numbers: 13 to 19 digits (spaces and dashes allowed) which pass the Luhn check, so ids and timestamps stay
function hideCards(text) {
    return text.replace(/\b(?:\d[ -]?){12,18}\d\b/g, found => {
        const digits = found.replace(/\D/g, "");
        let sum = 0;
        for (let i = 0; i < digits.length; i++) {
            let d = Number(digits[digits.length - 1 - i]);
            if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
            sum += d;
        }
        return sum % 10 === 0 ? "[card]" : found;
    });
}

function redactText(text) {
    return TEXT_PATTERNS.reduce((t, [pattern, label]) => t.replace(pattern, label), hideCards(text));
}

//A copy of the payload which is safe to keep: secrets and personal data hidden, and not too deep or too long
function clean(value, depth = 0) {
    if (value === null || typeof value !== "object") return typeof value === "string" ? redactText(value.slice(0, 500)) : value;
    if (depth >= 4) return "...";
    if (Array.isArray(value)) return value.slice(0, 20).map(v => clean(v, depth + 1));

    return Object.fromEntries(Object.entries(value).slice(0, 50)
        .map(([key, v]) => [key, HIDDEN_KEY.test(key) ? "***" : clean(v, depth + 1)]));
}

function describe(eventName, payload, opts, type) {
    if (!enabled() || typeof eventName !== "string" || excluded(eventName)) return null;

    const parent = opts && opts.parentCtx;
    const user = parent?.meta?.user;
    const service = parent?.service?.name || parent?.action?.name?.split(".").slice(0, -1).join(".") || "";
    const plugins = typeof PLUGINS !== "undefined" && PLUGINS.listPlugins ? PLUGINS.listPlugins() : [];

    let body = "";
    try {
        body = JSON.stringify(clean(payload)) || "";
    } catch (err) {
        body = "(not readable)";
    }
    const max = Number(process.env.EVENT_LOG_PAYLOAD_BYTES || 8000);

    return {
        event_name: eventName,
        event_type: type,
        source_node: broker ? broker.nodeID : "",
        source_service: service,
        source_action: parent?.action?.name || "",
        plugin: (payload && (payload.plugin || payload.pluginid)) || plugins.find(p => p.toLowerCase() === service.toLowerCase()) || "",
        appid: parent?.meta?.appInfo?.appid || "",
        user_id: user?.userId || user?.username || "",
        trace_id: parent?.requestID || "",
        payload: body.length > max ? body.slice(0, max) + "...(cut)" : body,
        payload_size: body.length,
        created_on: new Date().toISOString().slice(0, 19).replace("T", " ")
    };
}

function tap(eventName, payload, opts, type) {
    const row = describe(eventName, payload, opts, type);
    if (!row) return;

    buffer.push(row);
    if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
}

//Sends everything which is waiting, 500 rows at a time. If the AppServer cannot be reached the rows are dropped,
//the log never holds up the worker.
function flush() {
    if (!broker) return;

    while (buffer.length) {
        const rows = buffer.splice(0, PER_SEND);
        Promise.resolve(broker.emit("logs.event", { rows })).catch(() => {});
    }
}

module.exports = {
    describe,
    flush,

    middleware: {
        created(b) {
            broker = b;
            setInterval(flush, FLUSH_MS).unref();
        },
        emit(next) {
            return (eventName, payload, opts) => {
                tap(eventName, payload, opts, "emit");
                return next(eventName, payload, opts);
            };
        },
        broadcast(next) {
            return (eventName, payload, opts) => {
                tap(eventName, payload, opts, "broadcast");
                return next(eventName, payload, opts);
            };
        }
    }
};
