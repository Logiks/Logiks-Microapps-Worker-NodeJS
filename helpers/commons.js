//All common functions are defined here

const path = require("path");

module.exports = {

	initialize: function() {
        
    },

	//For worker.* services : only the AppServer may call them, not plugins or other workers
	assertAppServer: function(ctx) {
		if(!String(ctx.nodeID).startsWith("gateway-")) {
			throw new LogiksError("Only the AppServer can call this", 403, "APPSERVER_ONLY");
		}
	},

	//Resolves a requested folder/file inside baseDir.
	//Returns null for anything that could leave baseDir, and for hidden files such as .env
	resolveWithin: function(baseDir, folder, file) {
		const parts = [folder || "", file];
		for(const part of parts) {
			if(typeof part !== "string" || part.includes("\0") || path.isAbsolute(part)) return null;
			if(part.split(/[\/\\]/).some(seg => seg.startsWith("."))) return null;
		}
		const target = path.resolve(baseDir, ...parts);
		return target.startsWith(path.resolve(baseDir) + path.sep) ? target : null;
	},
}
