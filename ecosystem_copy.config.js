module.exports = {
  apps : [{
    name: 'Logiks_Worker',
    script: 'index.js',
    instances : '1',
    watch: ["services/*"],
    max_memory_restart: '1024M',
    kill_timeout: 12000,
    exec_mode : "cluster",
    env: {
        "NODE_ENV": "production"
    }
  }]
};
