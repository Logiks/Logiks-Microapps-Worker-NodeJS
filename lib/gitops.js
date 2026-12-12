// Git for updating code: a plugin folder, or the application itself (worker or AppServer).
// The same file is in the AppServer and in the Worker. Keep the two copies equal.
//
//   info      branch, commit, remote (without credentials), uncommitted changes
//   check     fetches from the remote and says how many commits the folder is behind, with their subjects
//   update    fast-forwards to the remote, runs the steps which follow (install, migrate, ...). If any step
//             fails, the folder is put back to the commit it had before (git reset --hard), and the error
//             says so (rolledBack: true)
//   rollback  puts the folder back to a commit
//
// Only a fast-forward is done, so local commits are never merged or lost. An update is refused when there
// are uncommitted changes, because rolling back would erase them.
// Git runs without prompts, without hooks, and without the ext protocol. Which URLs may be cloned is decided
// by the caller (plugin installs accept https only).

"use strict";

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const COMMIT = /^[0-9a-f]{7,40}$/i;
const TIMEOUT = { local: 15000, network: 90000 };

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "-c", "core.fsmonitor=false"];

class GitError extends Error {
	constructor(message, status = 500, type = "GIT_ERROR", data = {}) {
		super(message);
		this.name = "GitError";
		this.code = status;
		this.type = type;
		this.data = data;
	}
}

function run(cwd, args, timeout = TIMEOUT.local) {
	return new Promise((resolve, reject) => {
		execFile("git", [...SAFE, ...args], {
			cwd,
			timeout,
			maxBuffer: 8 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GCM_INTERACTIVE: "never", LC_ALL: "C" }
		}, (err, stdout, stderr) => {
			if (!err) return resolve(stdout.trim());
			if (err.code === "ENOENT") return reject(new GitError("git is not installed on this host", 501, "GIT_MISSING"));
			reject(new GitError(redact((stderr || err.message).trim()).substring(0, 500), 500, "GIT_FAILED"));
		});
	});
}

// A password or token inside a URL must not reach logs or answers
function redact(text) {
	return String(text).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@");
}

// Only a folder which has its own .git is a repository here. A plugin folder inside the application's
// repository would otherwise be taken for part of that repository.
function isRepo(dir) {
	return fs.existsSync(path.join(dir, ".git"));
}

function assertRepo(dir) {
	if (!isRepo(dir)) throw new GitError("This folder is not a git repository", 409, "NOT_A_REPO");
}

async function info(dir) {
	assertRepo(dir);

	const [branch, line, status, remote] = await Promise.all([
		run(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
		run(dir, ["log", "-1", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI"]),
		run(dir, ["status", "--porcelain", "--untracked-files=no"]),
		run(dir, ["config", "--get", "remote.origin.url"]).catch(() => "")
	]);
	const [commit, short, subject, author, date] = line.split("\x1f");

	return {
		branch,
		commit,
		short,
		subject,
		author,
		committedAt: date,
		remote: redact(remote),
		dirty: status ? status.split("\n").length : 0
	};
}

async function check(dir) {
	assertRepo(dir);

	await run(dir, ["fetch", "--prune", "origin"], TIMEOUT.network);

	let upstream;
	try {
		upstream = await run(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
	} catch (e) {
		throw new GitError("The branch has no upstream branch to compare with", 409, "NO_UPSTREAM");
	}

	const [counts, log] = await Promise.all([
		run(dir, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]),
		run(dir, ["log", "HEAD..@{u}", "-n", "20", "--format=%h%x1f%s%x1f%an%x1f%cI"])
	]);
	const [ahead, behind] = counts.split(/\s+/).map(Number);

	return {
		upstream,
		ahead,
		behind,
		upToDate: behind === 0,
		diverged: ahead > 0 && behind > 0,
		commits: log ? log.split("\n").map(l => { const [short, subject, author, date] = l.split("\x1f"); return { short, subject, author, date }; }) : [],
		current: await info(dir)
	};
}

async function changedFiles(dir, from, to) {
	const out = await run(dir, ["diff", "--name-only", `${from}`, `${to}`]);
	return out ? out.split("\n") : [];
}

// steps(change) runs after the new code is in place, change = { from, to, files }. If it throws, the code goes back.
async function update(dir, steps = async () => {}) {
	assertRepo(dir);

	const before = await info(dir);
	if (before.dirty) throw new GitError(`There are ${before.dirty} uncommitted changes. Commit or discard them first.`, 409, "DIRTY");

	const state = await check(dir);
	if (state.diverged) throw new GitError("Local commits and remote commits differ, a fast-forward is not possible", 409, "DIVERGED");
	if (state.upToDate) return { updated: false, from: before.commit, to: before.commit, files: [] };

	try {
		await run(dir, ["merge", "--ff-only", "@{u}"], TIMEOUT.network);
		const after = await info(dir);
		const files = await changedFiles(dir, before.commit, after.commit);

		await steps({ from: before.commit, to: after.commit, files });

		return { updated: true, from: before.commit, to: after.commit, files, commits: state.commits };
	} catch (err) {
		// Back to where it was. This must work even when the step failed halfway.
		let rolledBack = false;
		try { await run(dir, ["reset", "--hard", before.commit]); rolledBack = true; } catch (e) { /* reported below */ }

		err.rolledBack = rolledBack;
		err.data = { ...(err.data || {}), from: before.commit, rolledBack };
		if (err instanceof GitError) err.message += rolledBack ? " (rolled back)" : " (rollback failed)";
		else err.message = `${err.message}${rolledBack ? " (rolled back)" : " (rollback failed)"}`;
		throw err;
	}
}

async function rollback(dir, commit) {
	assertRepo(dir);
	if (!COMMIT.test(String(commit))) throw new GitError("Invalid commit", 400, "INVALID_COMMIT");

	await run(dir, ["cat-file", "-e", `${commit}^{commit}`]).catch(() => { throw new GitError("This commit is not in the repository", 404, "COMMIT_NOT_FOUND"); });
	await run(dir, ["reset", "--hard", commit]);

	return info(dir);
}

// Clones into a new folder. Only https (and ssh when allowed) URLs, shallow, no submodules.
async function clone(url, target, ref) {
	const args = ["clone", "--depth", "1", "--no-tags", "--single-branch"];
	if (ref) args.push("--branch", ref);
	args.push("--", url, target);

	await run(path.dirname(target), args, TIMEOUT.network * 3);
	return info(target);
}

module.exports = { GitError, run, redact, isRepo, info, check, update, rollback, clone, COMMIT };
