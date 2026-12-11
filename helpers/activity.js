//Keeps track of the requests this worker is running right now (a Moleculer middleware)

const RUNNING = new Set();

module.exports = {

	initialize: function() {

	},

	list: function() {
		return Array.from(RUNNING, job => ({
			action: job.action,
			runningMs: Date.now() - job.started
		}));
	},

	middleware: {
		localAction(next, action) {
			return function(ctx) {
				const job = { action: action.name, started: Date.now() };
				RUNNING.add(job);

				return next(ctx).finally(() => RUNNING.delete(job));
			};
		}
	}
};
