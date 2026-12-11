//All common functions are defined here

module.exports = {

	initialize: function() {
        
    },

	//For worker.* services : only the AppServer may call them, not plugins or other workers
	assertAppServer: function(ctx) {
		if(!String(ctx.nodeID).startsWith("gateway-")) {
			throw new LogiksError("Only the AppServer can call this", 403, "APPSERVER_ONLY");
		}
	},
}
