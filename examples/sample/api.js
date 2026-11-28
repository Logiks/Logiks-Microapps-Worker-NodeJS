module.exports = {
  
  test1: async function(params, ctx) {
    console.log("DEMO.test1", params, ctx);
    return {"status": "ok", "data": "Demo Test1 - Demo", "params": params};
  },

  test2: async function(params, ctx) {
    console.log("DEMO.test2", params, ctx);
    return {"status": "ok", "data": "Demo Test2 - Demo", "params": params};
  }
};
