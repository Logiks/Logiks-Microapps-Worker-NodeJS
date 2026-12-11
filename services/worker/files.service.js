//File Controls for accessing and updating files in this node

"use strict";

const os = require("os");
const fs = require("fs");
const path = require("path");
const fsPromise = require("fs").promises;

module.exports = {
    name: "worker.files",

    actions: {
        stats: {
            description: "Get File System Stats",
            handler(ctx) {
                return {
                    "PLUGINS": [],
                    "ASSETS": [],
                    "WWW": [],
                    "SERVICES": [],
                    "CONTROLLERS": [],
                    // "HELPERS": [],
                    // "DOCS": [],
                    // "TOOLS": []
                };
            }
        },
        listFiles: {
            description: "Get List of Files",
            handler(ctx) {
                console.log("ADMIN_PLUGIN_FILES", ctx.params, ctx.meta);

                return {
                    "FILES": []
                };
            }
        },
        getFile: {
            description: "",
            handler(ctx) {
                return {};
            }
        },
        putFile: {
            description: "",
            handler(ctx) {
                return {};
            }
        },
        getVers: {
            description: "",
            handler(ctx) {
                return {};
            }
        },
        revertFile: {
            description: "",
            handler(ctx) {
                return {};
            }
        },
        hotLoadFile: {
            description: "",
            handler(ctx) {
                return {};
            }
        }
    },
    events: {
        
    }
}