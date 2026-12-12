module.exports = {
  apps : [{
    name: 'Logiks_Worker',
    script: 'index.js',
    instances : '1',
    watch: false,                 //set to ["services/*"] in development only
    max_memory_restart: '1024M',
    kill_timeout: 12000,
    exec_mode : "cluster",         //instances may be raised: each one gets its own slot of data/, see helpers/instance.js
    env: {
        "NODE_ENV": "production"
    }
  }]
};
