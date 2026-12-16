//For Starting the Plugin

const { ServiceBroker } = require("moleculer");
const { MoleculerError } = require("moleculer").Errors;
const os = require("os");
const REMOTECONFIG = require("../lib/remoteconfig");

// Blue/Green deployment flag: "blue" or "green"
const WORKER_COLOR = process.env.WORKER_COLOR || "blue";

// Heartbeat interval
const HEARTBEAT_INTERVAL_MS = 10_000;

//Time of the last heartbeat the AppServer answered
let LAST_HEARTBEAT = 0;

//Set once connected, registers this worker with the AppServer
let REGISTER = null;

//Set once connected, runs the graceful drain
let SHUTDOWN = null;
let SIGNALS_HOOKED = false;

//Error Controller
class LogiksError extends MoleculerError {
  constructor(message = "Source Not Found", errCode = 404, errShortName = "INTERNAL_ONLY", errObj = {}) {
    super(message, errCode, errShortName, errObj);
    this.name = "LogiksError";
  }
}
global.LogiksError = LogiksError;

module.exports = {

	initialize: async function() {
        console.log("\n\x1b[32m%s\x1b[0m","MicroApp Initialization Completed");
    },

	//Send this worker's plugins, menus and policies to the AppServer again, eg. after a plugin was reloaded
	reRegister: async function() {
		if(REGISTER) await REGISTER();
	},

	lastHeartbeat: function() {
		return LAST_HEARTBEAT;
	},

	start: async function() {
		const broker = new ServiceBroker({
			nodeID: `worker-${process.env.NODE_ID}-${os.hostname()}-${process.pid}`,
			transporter: process.env.TRANSPORTER || "nats://localhost:4222",
			namespace: process.env.NAMESPACE || "default",

			metadata: {
				// authToken: process.env.CLUSTER_TOKEN,
				role: "worker",
				version: "1.0.0",
				uptime: Date.now(),
				color: WORKER_COLOR,
				// region: "us-east",
				// zone: "asia"
			},

			serializer: process.env.TRANSPORTER_SERIALIZER || "json",
			logger: true,
			// logger: console,
			logLevel: process.env.PLUGIN_LOG_LEVEL,//"info",

			requestTimeout: Number(process.env.CLUSTER_CALL_TIMEOUT_MS) || 600000,
			retryPolicy: {
				enabled: true,
				retries: 3,
				//Only retry what never ran. A timed out or dropped request may still be running, and a retry
				//would run it again and duplicate its writes
				check: (err) => ["SERVICE_NOT_FOUND", "SERVICE_NOT_AVAILABLE", "QUEUE_FULL"].includes(err?.type)
			},

			metrics: true,

			//on stop, wait for running requests to finish
			tracking: {
				enabled: true,
				shutdownTimeout: 10_000
			},

			middlewares: [ACTIVITY.middleware, EVENTTAP.middleware]
		});
		
		// Load all local services
		broker.loadServices("./services", "**/*.service.js");

		return broker;
	},

	//Stops the heartbeat, drains from the AppServer and stops the broker. Safe to call twice.
	shutdown: async function(signal = "manual", opts = {}) {
		return SHUTDOWN ? SHUTDOWN(signal, opts) : undefined;
	},

	connect: async function(broker, callback) {
		const RETRY_MIN_MS = Number(process.env.REGISTER_RETRY_MS) || 5000;
		const RETRY_MAX_MS = Math.max(RETRY_MIN_MS, 60_000);

		let stopping = false;
		let registering = null;       //the one registration in flight, shared by every caller
		let started = false;          //node events before broker.start() finished are covered by the startup registration
		let heartbeatTimer = null;
		let lastState = null;         //last value given to callback, so it only hears about changes

		function notify(state) {
			if (lastState === state) return;
			lastState = state;
			console.log(state ? "\n\x1b[34m%s\x1b[0m" : "\n\x1b[31m%s\x1b[0m",
				state ? "MicroApp Started & Connected to Cluster" : "MicroApp Started & But could not connect Cluster");
			try { callback(state); } catch (e) { log_error("connect callback failed:", e.message); }
		}

		//Only the AppServer counts: other workers joining or leaving the bus must not trigger anything
		function isMainNode(node) {
			return !!(node && Array.isArray(node.services) && node.services.some(s => s.name === "system"));
		}

		function sleep(ms) {
			return new Promise(res => { setTimeout(res, ms); });
		}

		async function buildPayload() {
			return {
				nodeID: broker.nodeID,
				token: process.env.CLUSTER_TOKEN,
				role: "worker",
				nodeKey: process.env.NODE_ID || "default",
				meta: broker.metadata,
				host: os.hostname(),
				pid: process.pid,
				pwd: LOGIKS_CONFIG.ROOT_PATH,
				color: WORKER_COLOR,
				services: getLocalServiceNames(broker),
				menus: await PLUGINS.getMenus(),
				plugins: PLUGINS.listPlugins(),
				policies: PLUGINS.listPluginPolicies()
			};
		}

		async function runRegistration() {
			let attempt = 0;
			let delay = RETRY_MIN_MS;

			while (!stopping) {
				attempt++;
				try {
					//rebuilt each attempt, plugins and menus may have changed while waiting
					const a1 = await broker.call("system.registerWorker", await buildPayload(), {
						timeout: 5000,
						retries: 0
					});

					//before anything which reads the settings: the migration, the plugin install
					await REMOTECONFIG.sync(broker);

					await BASEAPP.connect(broker);
					LAST_HEARTBEAT = Date.now();

					broker.logger.info("Worker successfully registered with main broker", a1);
					return true;
				} catch (err) {
					let hint = "";
					if (err && err.type === "SERVICE_NOT_FOUND") {
						hint = ` (AppServer not visible. This worker speaks protocol ${broker.PROTOCOL_VERSION}; an AppServer on another moleculer version drops its packets, check both run the same one)`;
					} else if (err && (err.code === 401 || err.code === 403)) {
						hint = " (rejected by AppServer, check CLUSTER_TOKEN)";
					}
					console.error("ERROR Registering Application", err && err.message, hint);
					broker.logger.warn(`Main broker not ready yet or I am unauthorised. Retry ${attempt} in ${Math.round(delay / 1000)}s...${hint}`);

					await sleep(delay);
					delay = Math.min(delay * 2, RETRY_MAX_MS);
				}
			}
			return false;
		}

		//Every trigger (startup, reconnect, AppServer joining) shares one run
		function registerWithMainBroker() {
			if (stopping) return Promise.resolve(false);
			if (!registering) {
				registering = runRegistration().finally(() => { registering = null; });
			}
			return registering;
		}
		REGISTER = registerWithMainBroker;

		// -------------------------
		// HEARTBEAT TO MAIN BROKER
		// -------------------------
		function startHeartbeat() {
			if (heartbeatTimer) return;

			heartbeatTimer = setInterval(async () => {
				try {
					const mem = process.memoryUsage();
					const load = os.loadavg()[0];

					const answer = await broker.call("system.workerHeartbeat", {
						nodeID: broker.nodeID,
						color: WORKER_COLOR,
						ts: Date.now(),
						metrics: {
							load,
							rss: mem.rss,
							heapUsed: mem.heapUsed
						},
						config: REMOTECONFIG.state()
					}, { timeout: 3000 });

					//the AppServer wants other settings than these: fetch them, without holding the next heartbeat
					if (REMOTECONFIG.isStale(answer && answer.configRev)) REMOTECONFIG.sync(broker);

					LAST_HEARTBEAT = Date.now();

				} catch (err) {
					broker.logger.warn("Heartbeat failed", err.message);
				}
			}, HEARTBEAT_INTERVAL_MS);
			if (heartbeatTimer.unref) heartbeatTimer.unref();
		}

		// -------------------------
		// GRACEFUL DRAIN (ROLLING RESTART SAFETY)
		// -------------------------
		let shuttingDown = null;
		async function gracefulShutdown(signal, opts = {}) {
			if (shuttingDown) return shuttingDown;        //a second signal waits for the first drain

			shuttingDown = (async () => {
				const exit = opts.exit !== false ? (code => process.exit(code)) : (() => {});
				stopping = true;
				if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }

				broker.logger.warn(`Drain started (${signal}), notifying main broker...`);

				let code = 0;
				try {
					//Tell main broker to stop routing traffic here
					await broker.call("system.drainWorker", { nodeID: broker.nodeID }, { timeout: 5000 });
				} catch (err) {
					broker.logger.error("Drain notice failed, stopping anyway", err.message);
					code = 1;
				}

				try {
					broker.logger.info("Waiting for in-flight requests to complete...");
					await broker.stop();       //always, so running requests still finish
					broker.logger.info("Worker stopped" + (code ? " without a clean drain" : " safely"));
				} catch (err) {
					broker.logger.error("Stopping the broker failed", err.message);
					code = 1;
				}
				exit(code);
				return code;
			})();
			return shuttingDown;
		}
		SHUTDOWN = gracefulShutdown;

		if (!SIGNALS_HOOKED) {
			SIGNALS_HOOKED = true;
			process.on("SIGINT", () => SHUTDOWN && SHUTDOWN("SIGINT"));
			process.on("SIGTERM", () => SHUTDOWN && SHUTDOWN("SIGTERM"));
		}

		// -------------------------
		// AUTO RE-REGISTER ON RECONNECT
		// -------------------------
		function setupReconnectListener() {
			// Transporter exists AFTER broker.start()
			const tx = broker.transit && broker.transit.tx;
			const client = tx && tx.client;
			if (client && client.on) {
				// For NATS / MQTT / AMQP. Startup is covered by the first registration
				client.on("reconnect", () => {
					broker.logger.warn("Transporter reconnected, re-registering worker...");
					registerWithMainBroker();
				});
			}
		}

		broker.logger.info(`Moleculer ${broker.MOLECULER_VERSION}, protocol ${broker.PROTOCOL_VERSION}`);

		broker.localBus.on("$node.connected", payload => {
			if (!started || !isMainNode(payload.node)) return;
			broker.logger.info("AppServer connected:", payload.node.id);
			registerWithMainBroker().then(ok => { if (ok) notify(true); });
		});

		broker.localBus.on("$node.disconnected", payload => {
			if (!isMainNode(payload.node)) return;
			broker.logger.warn("AppServer disconnected:", payload.node.id);
			notify(false);
		});

		try {
			await broker.start();
			started = true;
			broker.logger.info("MicroApp Started");

			setupReconnectListener();
			startHeartbeat();

			notify(await registerWithMainBroker());
		} catch (err) {
			log_error(`Error occured! ${err.message}`);
			notify(false);
		}

		return broker;
	}
}

function getLocalServiceNames(broker) {
	const list = broker.registry.getServiceList({ onlyLocal: true });
	return list.map(svc => svc.name);
}