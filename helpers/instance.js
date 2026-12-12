//Who am I, when several workers share one NODE_ID and one data/ folder (eg. PM2 exec_mode "cluster" with instances > 1,
//or a zero downtime `pm2 reload` where the new process starts before the old one has stopped).
//
//Every process claims the lowest free slot of its NODE_ID with a lock file in <INSTANCE_DIR or root/data/instances>.
//Slot 0 is just NODE_ID, so a single worker keeps the file names it always had. Slot 1 is "<NODE_ID>-1", and so on.
//LONGJOBS, TASKS and EVENTLOG store their files under that id, so two processes never write the same file.
//
//A lock is held while its process is alive and has touched the file in the last LEASE_MS. It is never deleted:
//a lock that is no longer held marks a slot that may still have work in it, which another process takes over, see
//INSTANCE.orphans(). A slot is free to claim again once it has been taken over or is empty.
//
//  INSTANCE.id()        "shop-node", "shop-node-1", ...
//  INSTANCE.slot()      0, 1, ...
//  INSTANCE.orphans()   [{ id, release() }] slots of this NODE_ID that nobody holds, now held by this process.
//                       Call release() once their work is moved, it frees the slot for the next start.

const fs = require("fs");
const path = require("path");

const LEASE_MS = 60_000;            //a holder that did not touch the lock for this long is gone, even if its pid exists again
const TOUCH_MS = 10_000;
const MINE = new Map();             //NODE_ID -> { slot, file }
const HELD = new Set();             //lock files this process holds, kept alive by one timer
let TIMER = null;

function nodeID() {
	return process.env.NODE_ID || "default";
}

function dir() {
	const root = (global.LOGIKS_CONFIG && LOGIKS_CONFIG.ROOT_PATH) || process.cwd();
	return process.env.INSTANCE_DIR || path.join(root, "data", "instances");
}

const lockFile = (node, slot) => path.join(dir(), `${node}.${slot}.lock`);
const idOf = (node, slot) => slot === 0 ? node : `${node}-${slot}`;

function alive(pid) {
	if(!(pid > 0)) return false;           //0 marks a released lock, and kill(0) would signal our own group
	try { process.kill(pid, 0); return true; } catch(e) { return e.code === "EPERM"; }
}

//is this lock file held by a live process
function held(file) {
	try {
		const { pid } = JSON.parse(fs.readFileSync(file, "utf8"));
		if(pid === process.pid) return HELD.has(file);
		return alive(pid) && Date.now() - fs.statSync(file).mtimeMs < LEASE_MS;
	} catch(e) {
		return false;       //missing or unreadable (half written): not held
	}
}

//take the lock if nobody holds it. link() is atomic: of several processes only one creates the file
function tryClaim(file) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }));
	try {
		for(let round = 0; round < 2; round++) {
			try {
				fs.linkSync(tmp, file);
				HELD.add(file);
				keepAlive();
				return true;
			} catch(e) {
				if(e.code !== "EEXIST") throw e;
			}
			if(held(file)) return false;

			//stale: move it away (only one process succeeds), then try again
			const old = `${file}.stale.${process.pid}`;
			try { fs.renameSync(file, old); } catch(e) { if(e.code === "ENOENT") continue; throw e; }
			const taken = held(old);                     //moved a lock somebody just made? put it back
			if(taken) { try { fs.linkSync(old, file); } catch(_) {} }
			fs.rmSync(old, { force: true });
			if(taken) return false;
		}
		return false;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

function keepAlive() {
	if(TIMER) return;
	TIMER = setInterval(() => {
		const now = new Date();
		for(const f of HELD) { try { fs.utimesSync(f, now, now); } catch(_) {} }
	}, TOUCH_MS);
	TIMER.unref();
}

function release(file) {
	HELD.delete(file);          //the file stays: it tells the next process the slot exists, held by nobody
	try { fs.writeFileSync(file, JSON.stringify({ pid: 0, at: Date.now() })); } catch(_) {}
}

function claim() {
	const node = nodeID();
	let mine = MINE.get(node);
	if(mine) return mine;

	for(let slot = 0; ; slot++) {
		const file = lockFile(node, slot);
		if(tryClaim(file)) {
			mine = { slot, file };
			MINE.set(node, mine);
			process.on("exit", () => release(file));
			return mine;
		}
	}
}

const api = module.exports = {

	id: function() {
		return idOf(nodeID(), claim().slot);
	},

	slot: function() {
		return claim().slot;
	},

	//Slots of this NODE_ID that nobody holds. They are taken for the caller, who moves their work and calls release()
	orphans: function() {
		const node = nodeID();
		const mine = claim();
		const out = [];
		let files = [];
		try { files = fs.readdirSync(dir()); } catch(_) { return out; }

		for(const name of files) {
			const m = name.match(/^(.+)\.(\d+)\.lock$/);
			if(!m || m[1] !== node) continue;
			const slot = Number(m[2]);
			const file = path.join(dir(), name);
			if(slot === mine.slot || HELD.has(file)) continue;
			if(tryClaim(file)) out.push({ id: idOf(node, slot), slot, release: () => release(file) });
		}
		return out;
	}
};
