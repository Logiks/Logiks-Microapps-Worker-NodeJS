//A tiny stand-in for a Redis server, enough for the lock of singleton tasks: SET key value PX ms NX, plus what ioredis
//asks when it connects. It speaks the real Redis protocol, so the real ioredis client is what gets tested.
//  const server = await startFakeRedis();   server.url   server.keys   server.close()
const net = require("net");

//Takes complete commands off the front of the buffer. A command is: *N \r\n then N times ($len \r\n data \r\n).
//Several commands can arrive in one packet, and one can arrive in pieces.
function takeCommands(state) {
    const commands = [];
    for (;;) {
        const text = state.pending.toString("latin1");
        if (text[0] !== "*") { state.pending = Buffer.alloc(0); break; }
        let at = text.indexOf("\r\n");
        if (at < 0) break;
        const count = parseInt(text.slice(1, at), 10);
        at += 2;
        const parts = [];
        for (let i = 0; i < count; i++) {
            const lenEnd = text.indexOf("\r\n", at);
            if (lenEnd < 0) return commands;
            const len = parseInt(text.slice(at + 1, lenEnd), 10);
            if (text.length < lenEnd + 2 + len + 2) return commands;     //the rest has not arrived yet
            parts.push(text.slice(lenEnd + 2, lenEnd + 2 + len));
            at = lenEnd + 2 + len + 2;
        }
        commands.push(parts);
        state.pending = state.pending.subarray(at);
    }
    return commands;
}

module.exports = function startFakeRedis() {
    const keys = new Map();                    //key -> { value, expires }
    const live = k => { const e = keys.get(k); if (e && e.expires <= Date.now()) keys.delete(k); return keys.get(k); };

    const server = net.createServer(socket => {
        const state = { pending: Buffer.alloc(0) };
        socket.on("data", data => {
            state.pending = Buffer.concat([state.pending, data]);
            for (const cmd of takeCommands(state)) {
                const name = cmd[0].toUpperCase();
                if (name === "INFO") {
                    const info = "# Server\r\nredis_version:7.0.0\r\n";
                    socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
                } else if (name === "SET") {
                    const [, key, value, ...opts] = cmd;
                    const up = opts.map(o => o.toUpperCase());
                    const px = up.includes("PX") ? parseInt(opts[up.indexOf("PX") + 1], 10) : Infinity;
                    if (up.includes("NX") && live(key)) socket.write("$-1\r\n");
                    else { keys.set(key, { value, expires: Date.now() + px }); socket.write("+OK\r\n"); }
                } else {
                    socket.write("+OK\r\n");
                }
            }
        });
        socket.on("error", () => {});
    });

    return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({
        url: `redis://127.0.0.1:${server.address().port}`,
        keys: () => Array.from(keys.keys()).filter(k => live(k)),
        close: () => server.close()
    })));
};
