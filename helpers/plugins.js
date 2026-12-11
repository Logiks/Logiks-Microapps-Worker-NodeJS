//Plugin Management

const fsPromise = require("fs").promises;
const Module = require("module");
const path = require("path");
const { execSync } = require("child_process");

var PLUGIN_REQUIRE = false;

const RELOADING = {};     //pluginID -> the reload that is going on or was last
const PLUGIN_CATALOG = {};
const PLUGIN_CONFIGS = {};
var PLUGIN_POLICIES = {};
const APPINDEX = {
    "CONTROLLERS":{},
    "PROCESSORS": {},
    "DATA": {},
    "ROUTES": {}
};

module.exports = {

	initialize: async function() {
        
    },

    getMenus: async function() {
        const tasks = Object.entries(PLUGIN_CATALOG).flatMap(
            ([pluginName, pluginData]) =>
            (pluginData.menus || []).map(menu => ({
                pluginName,
                menu
            }))
        );

        const results = await Promise.all(
            tasks.map(async ({ pluginName, menu }) => {
				const content = await fetchFile(pluginName, "menus", menu);
				return [`${pluginName}-${menu}`, content]; // [key, value]
            })
        );

        return Object.fromEntries(results);
    },

	listPlugins: function() {
		return Object.keys(PLUGIN_CATALOG);
	},

	//Plugin folders on disk, including the ones which failed to load
	listPluginFolders: function() {
		return fs.readdirSync(path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins"), { withFileTypes: true })
			.filter(e => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith("."))
			.filter(e => !["z", "x", "y", "temp"].includes(e.name.split("_")[0]))
			.map(e => e.name);
	},

	//logiks.json of a loaded plugin
	getConfig: function(pluginID) {
		return PLUGIN_CONFIGS[pluginID]?.CONFIG;
	},

	getController: function(controllerID) {
		return APPINDEX.CONTROLLERS[String(controllerID).toUpperCase()];
	},

	listPluginPolicies: function() {
		return PLUGIN_POLICIES;
	},

	getPluginRequire: function(pkgId) {
		return PLUGIN_REQUIRE(pkgId);
	},

    loadPlugins: async function(broker) {
        //Catalog the plugins folder
        var plugins = await fsPromise.readdir(LOGIKS_CONFIG.ROOT_PATH+"/plugins/", { withFileTypes: true });
        plugins = JSON.parse(JSON.stringify(plugins));
        plugins = plugins.filter(a=>(a.name[0]!="." && ["z", "x", "temp"].indexOf(a.name.split("_")[0])<0));//.map(a=>{a.name, a.path});

		await loadPluginCatalog(plugins);

		console.log("\n\x1b[32m%s\x1b[0m","Plugin Catalog Initalized and Loaded");
    },

	checkDependencies: async function(broker) {
		if(process.env.ENABLE_PLUGINS_INSTALL_DEPS!=="true") {
			console.log("\n\x1b[31m%s\x1b[0m", "Plugin Dependecies loading is disabled");
			return;
		}

		const plugins = Object.keys(PLUGIN_CATALOG);
		const deps = {};
		for(var i=0;i<plugins.length;i++) {
			const pluginID = plugins[i];
            // const pluginCatalog = PLUGIN_CATALOG[pluginID];
			const pluginConfig = PLUGIN_CONFIGS[pluginID];

			if(pluginConfig.CONFIG.dependencies) {
				Object.assign(deps, pluginConfig.CONFIG.dependencies || {});
			}
		}
		await installDeps(deps);

		PLUGIN_REQUIRE = Module.createRequire(
				path.resolve("./plugins/package.json")
			);

		console.log("\n\x1b[32m%s\x1b[0m","Plugin Dependecies installed and Loaded");
	},

    //Loading all Plugins and its Services
    activatePlugins: async function(broker) {
        const plugins = Object.keys(PLUGIN_CATALOG);
        for(var i=0;i<plugins.length;i++) {
            activatePlugin(broker, plugins[i]);
        }
        console.log("\n\x1b[34m%s\x1b[0m", "All Plugins Loaded and Activated");
    },

    //Loads the plugin again from its folder without restarting the worker: its api.js, routes.json, logiks.json,
    //menus and Express app. Meant for development, see docs/Readme_plugins.md. Also adds a new plugin
    //folder and takes away a deleted one. New npm dependencies still need a restart.
    //Reloads of one plugin run one after the other, a save and a request for a reload can come together
    reloadPlugin: function(broker, pluginID) {
        const run = (RELOADING[pluginID] || Promise.resolve()).catch(() => {}).then(() => reloadNow(broker, pluginID));
        RELOADING[pluginID] = run;
        return run;
    },

    //With PLUGINS_WATCH=true the worker reloads a plugin when its server files are saved. For development only
    watchPlugins: function(broker) {
        if(process.env.PLUGINS_WATCH !== "true") return null;

        const SERVER_FILE = /^(api\.js$|api\/|routes\.json$|logiks\.json$|menus\/)/;
        const timers = {};
        try {
            const watcher = fs.watch(path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins"), { recursive: true }, (event, filename) => {
                if(!filename) return;
                const [pluginID, ...rest] = filename.split(path.sep);
                const file = rest.join("/");
                if(!file || pluginID.startsWith(".") || pluginID === "node_modules" || file.endsWith(".tmp")) return;

                const express = PLUGIN_CONFIGS[pluginID]?.CONFIG?.express;
                if(!SERVER_FILE.test(file) && !(express && file.endsWith(".js") && !file.startsWith(express.public || "public"))) return;

                clearTimeout(timers[pluginID]);                                //an editor saves in several steps
                timers[pluginID] = setTimeout(() => {
                    module.exports.reloadPlugin(broker, pluginID).catch(e => log_error(`Reloading ${pluginID} failed`, e.message));
                }, 400);
            });
            watcher.unref();
            console.log("\x1b[33m%s\x1b[0m", "Plugins are reloaded when their server files change (PLUGINS_WATCH=true)");
            return watcher;
        } catch(e) {
            console.error("PLUGINS_WATCH could not start:", e.message);
            return null;
        }
    }
}

async function reloadNow(broker, pluginID) {
    const pluginDir = path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", pluginID);
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(pluginID)) throw new LogiksError("Not a plugin name", 400, "INVALID_PLUGIN_NAME");

    //stop what the old code gave to the cluster
    for(const name of new Set([pluginID, pluginID.toLowerCase()])) {
        let service;
        while((service = broker.getLocalService(name))) await broker.destroyService(service);
    }
    delete APPINDEX.CONTROLLERS[pluginID.toUpperCase()];
    delete global[pluginID.toUpperCase()];
    delete PLUGIN_CATALOG[pluginID];
    delete PLUGIN_CONFIGS[pluginID];
    delete PLUGIN_POLICIES[pluginID];

    //so that require() reads the files again. The cache is keyed by real paths, the plugins folder may sit behind a symbolic link
    const folders = [pluginDir];
    try { folders.push(fs.realpathSync(pluginDir)); } catch(e) {}
    for(const file of Object.keys(require.cache)) {
        if(folders.some(folder => file.startsWith(folder + path.sep)) && !file.includes(`${path.sep}node_modules${path.sep}`)) delete require.cache[file];
    }

    if(!["z", "x", "y", "temp"].includes(pluginID.split("_")[0])) await loadPluginCatalog([{ name: pluginID }]);

    const loaded = !!PLUGIN_CATALOG[pluginID];
    if(loaded) activatePlugin(broker, pluginID);

    if(global.TASKS) TASKS.syncConfig();                                  //its tasks in logiks.json may have changed
    BOOSTRAP.reRegister().catch(() => {});                                //menus, policies, services go to the AppServer again

    log_info(`Plugin ${pluginID} ${loaded ? "reloaded" : "unloaded (no usable logiks.json, or switched off)"}`);
    return { plugin: pluginID, loaded };
}

//The api, routes and events of one plugin
function activatePlugin(broker, pluginID) {
    //To Activate below files + other services
    console.log("\x1b[33m%s\x1b[0m", `Activating Plugin - ${pluginID}`);

    //api
    const apiFile = LOGIKS_CONFIG.ROOT_PATH+`/plugins/${pluginID}/api.js`;
    if(fs.existsSync(apiFile)) {
        try {
            APPINDEX.CONTROLLERS[pluginID.toUpperCase()] = require(apiFile);
            global[pluginID.toUpperCase()] = APPINDEX.CONTROLLERS[pluginID.toUpperCase()];
        } catch(e) {
            log_error(e);
        }
    }

    //routes
    const routeFile = LOGIKS_CONFIG.ROOT_PATH+`/plugins/${pluginID}/routes.json`;
    if(fs.existsSync(routeFile)) {
        try {
            const tempConfig = JSON.parse(fs.readFileSync(routeFile, "utf8"));
            loadPluginRoutes(broker, pluginID, tempConfig);
        } catch(e) {
            log_error(e);

            loadPluginRoutes(broker, pluginID, {
                "enabled": true,
                "routes": {}
            });
        }
    } else {
        loadPluginRoutes(broker, pluginID, {
            "enabled": true,
            "routes": {}
        });
    }
}

async function loadPluginCatalog(plugins) {
  	for (const pluginObj of plugins) {
    	const pluginName = pluginObj.name;

		if(["node_modules", "package-lock.json", "package.json"].includes(pluginName)) continue;
		if(["z", "x", "y"].includes(pluginName.split("_")[0])) continue;

		var logiksConfig = LOGIKS_CONFIG.ROOT_PATH+`/plugins/${pluginName}/logiks.json`;
		if(!fs.existsSync(logiksConfig)) {
			// delete PLUGIN_CATALOG[pluginName];
			console.log("\n\x1b[31m%s\x1b[0m", `Plugin not loaded ${pluginName} due to missing config - logiks.json`);
			continue;
		}

		//Load Logiks.json
		try {
			const tempConfig = JSON.parse(fs.readFileSync(logiksConfig, "utf8"));
			logiksConfig = tempConfig;
		} catch(e) {
			// delete PLUGIN_CATALOG[pluginName];
			console.log("\n\x1b[31m%s\x1b[0m", `Plugin not loaded ${pluginName} due to corrupt config - logiks.json`, e);
			continue;
		}
		PLUGIN_POLICIES[pluginName] = logiksConfig.policies;

    	PLUGIN_CATALOG[pluginName] = await catalogPlugins(
      		LOGIKS_CONFIG.ROOT_PATH + `/plugins/${pluginName}/`
    	);
		const pluginConfig = PLUGIN_CATALOG[pluginName];
		
		PLUGIN_CONFIGS[pluginName] = {
			"CONFIG": logiksConfig,
			"CATALOG": pluginConfig
		};
  	}
}

async function catalogPlugins(dirPath, depth = 0, returnTree = false) {
	if(depth>1) return false;
	const entries = await fsPromise.readdir(dirPath, { withFileTypes: true });

	// Skip anything starting with z_ or x_
	const filtered = entries.filter(a=>(a.name[0]!="." && ["z", "x", "temp"].indexOf(a.name.split("_")[0])<0));

	// Sort: files first, then folders (alphabetical inside each group)
	filtered.sort((a, b) => {
		if (a.isFile() && b.isDirectory()) return -1;
		if (a.isDirectory() && b.isFile()) return 1;
		return a.name.localeCompare(b.name);
	});

	const tree = [];
	const list = {};

	for (const entry of filtered) {
		const fullPath = path.join(dirPath, entry.name);

		if (entry.isDirectory()) {
			const children = await catalogPlugins(fullPath, depth+1);
			list[entry.name] = Object.values(children);
			tree.push({
				type: "folder",
				name: entry.name,
				path: fullPath,
				children
			});
		} else if (entry.isFile()) {
			list[entry.name.replace(/\.json/, '').replace(/\.js/, '')] = entry.name;
			tree.push({
				type: "file",
				name: entry.name,
				path: fullPath
			});
		}
	}
	if(returnTree) return tree;
	return list;
}

async function fetchFile(pluginID, folder, file) {
	const srcFile = LOGIKS_CONFIG.ROOT_PATH+`/plugins/${pluginID}/${folder}/${file}`;
	if(fs.existsSync(srcFile)) {
		try {
			const temp = JSON.parse(fs.readFileSync(srcFile, "utf8"));
			return temp;
		} catch(e) {
			return false;
		}
	} return false;
}

function loadPluginRoutes(broker, pluginName, routeConfig) {
	// if (!broker.getLocalService(pluginName)) {
	// 	throw new LogiksError(
	// 		"Plugin With Same Name Already Exists - "+pluginName,
	// 		501,
	// 		"INVALID_PLUGIN_NAME",
	// 		pluginName
	// 	);
	// }
	
	const serviceSchema = {
		name: pluginName,
		actions: {},
		methods: {},
		events: {}
	};

	if(routeConfig.enabled) {
		_.each(routeConfig.routes, function(conf, path) {
			var rPath = `/${pluginName}${path}`;
			if(conf.method==null) conf.method = "GET";

			if(!conf.params) conf.params = {};

			//generateNewAction(conf, rPath);
			rPath = rPath.replaceAll(/\//g,"_").replace(/:/g,'');
			if(rPath[0]=="_") rPath = rPath.substring(1);
			if(rPath.substring(rPath.length-1,rPath.length)=="_") rPath = rPath.substring(0,rPath.length-1);

			const tempConfig = {
				rest: {
					method: conf.method.toUpperCase(),
					// path: path,
					// fullPath: `/api/${pluginName}${path}`
					fullPath: `/api/services/${pluginName}${path}`
				},
				async handler(ctx) {
					return {
						"status": "okay",
						"results": await runAction(ctx, conf, path, rPath)
					};
				}
			}
			//console.log(">>>", `/api/services/${pluginName}${path}`);
			if(conf.params) tempConfig.params = conf.params;
			if(conf.meta) tempConfig.meta = conf.meta;
			if(conf.cache) tempConfig.cache = conf.cache;
			if(conf.description) tempConfig.description = conf.description;
			
			serviceSchema.actions[rPath] = tempConfig;

			// log_info(rPath, path, serviceSchema.actions[rPath]);
		})
	} else {
		log_info(`Route Not Enabled for ${pluginName}`);
	}

	serviceSchema.actions["source"] = {
		rest: {
			method: "GET",
			path: "/source"
		},
		params: {
			file: "string",
			folder: "string",
			silent: { type: "boolean", optional: true },
		},
		async handler(ctx) {
			// var ext = ctx.params.file.split(".");
			// ext = ext[ext.length-1];
			if(ctx.params.silent===null) ctx.params.silent = false;
			
			// console.log("SOURCE_CALLED", pluginName, ctx.params);
			log_info("SOURCE_CALLED", pluginName, ctx.params);

			const pluginDir = path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", pluginName);
			const FILES = [
				ctx.params.file,
				ctx.params.file.replace('.js', ".jsx"),
				ctx.params.file.replace('_mapp', ''),
				ctx.params.file.replace('_mapp', '').replace('.js', ".jsx"),
			].filter((value, index, self) => {
				return self.indexOf(value) === index;
			}).map(file => COMMONS.resolveWithin(pluginDir, ctx.params.folder, file));
			// log_info("FILES", FILES);
			
			const recache = ctx.params?.params?.recache === true || ctx.params?.params?.recache === "true";
			if(recache) {
				if(fs.existsSync(FILES[1])) FILES[0] = FILES[0]+"_1";
				if(FILES[2] && fs.existsSync(FILES[3])) FILES[2] = FILES[2]+"_1";
			}
			// console.log("FILES", FILES, ctx.params);
			
			for(let i=0;i<FILES.length;i++) {
				if(fs.existsSync(FILES[i])) {
					//Add Cachng Here if needed
					var ext = FILES[i].split(".");
          			ext = ext[ext.length - 1];

					//the .js may be a copy made from a .jsx earlier, if the .jsx was edited since, make it again
					if(ext=="js") {
						const jsx = newerJsx(FILES[i]);
						if(jsx) return await JITCOMPILER.compileJSX(jsx, { force: recache });
					}

					switch(ext) {
						case "jsx":
							const jsContent = await JITCOMPILER.compileJSX(FILES[i], { force: recache });

							return jsContent;
							break;
						case "json":
							var sourceData = fs.readFileSync(FILES[i], "utf8");
							try {
								const temp = JSON.parse(sourceData);
								if(temp) sourceData = temp;
							} catch(e) {log_error(e)}
							try {
								const fileScript = COMMONS.resolveWithin(pluginDir, ctx.params.folder, ctx.params.file.replace('.json', '.js'));
								if(fs.existsSync(fileScript)) {
									var scriptData = fs.readFileSync(fileScript, "utf8");
									sourceData.script = Buffer.from(scriptData).toString('base64');
								}
							} catch(e) {}
							return sourceData;
							break;
						default:
							var sourceData = fs.readFileSync(FILES[i], "utf8");
							return sourceData;
					}
				}
			}
			if(ctx.params.silent===false) {
				throw new LogiksError(
					"Invalid Source File",
					404,
					"INVALID_SOURCE_FILE",
					ctx.params
				);
			}
		}
	}

	serviceSchema.actions["www"] = {
		rest: {
			method: "GET",
			path: "/www"
		},
		params: {
			file: "string",
			folder: "string",
		},
		async handler(ctx) {
			const wwwDir = path.join(LOGIKS_CONFIG.ROOT_PATH, "plugins", pluginName, "www");
			const sourceFile = COMMONS.resolveWithin(wwwDir, ctx.params.folder, ctx.params.file);

			if(sourceFile && fs.existsSync(sourceFile)) {
				return fs.readFileSync(sourceFile, "utf8");
			}
			return "";
		}
	}

	serviceSchema.actions["assets"] = {
		rest: {
			method: "GET",
			path: "/assets"
		},
		params: {
			file: "string",
			folder: "string",
		},
		async handler(ctx) {
			const assetsDir = path.join(LOGIKS_CONFIG.ROOT_PATH, "assets");
			const sourceFile = COMMONS.resolveWithin(assetsDir, ctx.params.folder, ctx.params.file);

			if(sourceFile && fs.existsSync(sourceFile)) {
				return fs.readFileSync(sourceFile, "utf8");
			}
			return "";
		}
	}

	serviceSchema.actions["config"] = {
		params: {
			paramId: "string",
		},
		async handler(ctx) {
			const paramId = ctx.params.paramId;
			return PLUGIN_CONFIGS[pluginName]?.CONFIG[paramId] || {};
		}
	}

	//Express plugins: run an unmodified Express app inside this plugin (see helpers/expressbridge.js)
	try {
		const expressConf = PLUGIN_CONFIGS[pluginName]?.CONFIG?.express;
		if(expressConf) {
			Object.assign(
				serviceSchema.actions,
				EXPRESSBRIDGE.buildActions(pluginName, expressConf, LOGIKS_CONFIG.ROOT_PATH+`/plugins/${pluginName}/`)
			);
			log_info(`Express app bridged for plugin ${pluginName}`);
		}
	} catch (err) {
		log_error(`Express bridge failed for ${pluginName}`, err);
	}

	//add the api file functions to services for calling across system but don't expose them as API
	try {
		if(APPINDEX.CONTROLLERS[pluginName.toUpperCase()]) {
			Object.keys(APPINDEX.CONTROLLERS[pluginName.toUpperCase()]).forEach(a=>{
				serviceSchema.actions[a] = {
					rest: false,
					async handler(ctx) {
						return APPINDEX.CONTROLLERS[pluginName.toUpperCase()][a](ctx.params, ctx);
					}
				};
			})
		}
	} catch (err) {
		log_error(err)
	}

	//Event system
	try {
		if(routeConfig.events) {
			_.each(routeConfig.events, function(eventConf, eventKey) {
				if(eventConf.data!=null) {
					serviceSchema.events[eventKey] = {
						async handler(ctx) {
							// console.log("EVENT_LISTENER",pluginName, eventKey, eventConf, ctx);
							return await runAction(ctx, eventConf, eventKey, eventKey);
						}
					}
				}
			});
		}
	} catch (err) {
		log_error(err)
	}

	// log_info("PLUGIN", pluginName.toUpperCase(), serviceSchema);
	
	broker.createService(serviceSchema);

	var serviceSchema2 = _.cloneDeep(serviceSchema);
	serviceSchema2.name = serviceSchema2.name.toLowerCase();
	broker.createService(serviceSchema2);
}

//The .jsx next to a .js file, only when it was changed after the .js was made. A .js with no .jsx is left alone
function newerJsx(jsFile) {
	const jsxFile = jsFile.replace(/\.js$/, ".jsx");
	try {
		return fs.statSync(jsxFile).mtimeMs > fs.statSync(jsFile).mtimeMs ? jsxFile : null;
	} catch(e) {
		return null;
	}
}

async function runAction(ctx, config, path, rPath) {
	var METHOD_TYPE = "DATA";//DATA, ERROR, CONTROLLER
	var METHOD_PARAMS = {};
	const method = config.method;
	
	//Process CONFIG Setup
	switch(typeof config.data) {
		case "string":
			var METHOD = config.data.split(".");
			METHOD[0] = METHOD[0].toUpperCase();

			if(APPINDEX.CONTROLLERS[METHOD[0]]!=null) {
				if(APPINDEX.CONTROLLERS[METHOD[0]][METHOD[1]]!=null) {
					// log_info("METHOD FOUND", APPINDEX.CONTROLLERS[METHOD[0]][METHOD[1]]);

					METHOD_TYPE = "CONTROLLER";
					METHOD_PARAMS = APPINDEX.CONTROLLERS[METHOD[0]][METHOD[1]];

				} else {
					log_error(`Controller Method ${METHOD[0]}.${METHOD[1]} not found for ROUTE-${rPath}`);
					// if(CONFIG.strict_routes) return;

					METHOD_TYPE = "ERROR";
					METHOD_PARAMS = `Controller Method ${METHOD[0]}.${METHOD[1]} not found`;
				}
			} else {
				log_error(`Controller ${METHOD[0]} not found for ROUTE-${rPath}`);
				// if(CONFIG.strict_routes) return;

				METHOD_TYPE = "ERROR";
				METHOD_PARAMS = `Controller Method ${METHOD[0]}.${METHOD[1]} not found`;
			}
		break;
		default:
			METHOD_TYPE = "DATA";
			METHOD_PARAMS = config.data;
	}

	APPINDEX.ROUTES[`${method}::${rPath}`] = config;

	// log_info("runAction>>", METHOD_TYPE, METHOD_PARAMS, path, rPath, method, config, `${method}::${rPath}`, _.extend({}, ctx.params, ctx.query));
	// log_info("runAction_CTX>>", ctx);

	switch(METHOD_TYPE) {
		case "CONTROLLER":
			var data = await METHOD_PARAMS(_.extend({}, ctx.params, ctx.query), ctx, config, path, rPath);

			if(config.processor && config.processor.length>0 && config.processor.split(".").length>1) {
				const processorObj = config.processor.split(".");
				if(APPINDEX.PROCESSORS[processorObj[0].toUpperCase()] && typeof APPINDEX.PROCESSORS[processorObj[0].toUpperCase()][processorObj[1]]=="function") {
					data = APPINDEX.PROCESSORS[processorObj[0].toUpperCase()][processorObj[1]](data, config, ctx);
				}
			}

			return data;
			break;
		case "DATA":
			return METHOD_PARAMS;
			break;
		case "ERROR":
			return METHOD_PARAMS;
			break;
		default:
	}

	return false;
}

//For Future Usage
function generateController(controllerID, controllerConfig) {
    var newController = {};

    _.each(controllerConfig, function(confOri, funcKey) {
        newController[funcKey] = function(params, callback) {
            var conf = _.cloneDeep(confOri);
			log_info("GENERATED_CONTROLLER", funcKey);//, params, conf, confOri, controllerConfig[funcKey]

            switch(conf.type) {
                case "sql":
                    var additionalQuery = "";
                    if(conf.group_by) additionalQuery += ` GROUP BY ${conf.group_by}`;
                    if(conf.order_by) additionalQuery += ` ORDER BY ${conf.order_by}`;

                    if(!conf.where) conf.where = {};
                    _.each(conf.where, function(v,k) {
                        conf.where[k] = _replace(v, params);
                    })

                    _DB.db_selectQ("appdb", conf.table, conf.columns, conf.where, {}, function(data, errorMsg) {
                        if(errorMsg) callback([], "", errorMsg);
                        else callback(data, "");
                    }, additionalQuery);
                    break;
                default:
                    callback(false, "", "Controller Not Found");
            }
        }
    });

    return newController;
}

//installDeps overwrites package.json on every boot, this is secondary package.json and not main one
async function installDeps(deps) {
	if(deps['core']) delete deps['core'];

	const pkg = {
		name: "plugin-runtime",
		private: true,
		dependencies: deps
	};

	fs.writeFileSync(
		"./plugins/package.json",
		JSON.stringify(pkg, null, 2)
	);

	//Wait further process till all installation is completed
	execSync("npm install --omit=dev", {
		cwd: "./plugins",
		stdio: "inherit"
	});
}