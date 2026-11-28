//Development Support Utilities

"use strict";

module.exports = {
    name: "admin.dev",

    actions: {
        validatePlugin: {// → PASS / FAIL
            description: "Validates a given plugin",
            handler(ctx) {
                return {
                    "status": "pass",//fail
                    "message": "",
                    "pluginid": "",
                    "results": {}
                };
            }
        }
    }
}