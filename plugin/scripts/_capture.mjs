import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
//#region src/secret-store.ts
const SECRET_KEY = "AGENTMEMORY_SECRET";
function agentmemoryHomeDir() {
	return process.env["AGENTMEMORY_DATA_DIR"] || join(homedir(), ".agentmemory");
}
function secretFilePath() {
	return join(agentmemoryHomeDir(), "secret");
}
function usable(value) {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("${") && trimmed.endsWith("}")) return "";
	return trimmed;
}
function unquote(value) {
	const quote = value[0];
	if ((quote === "\"" || quote === "'") && value.length > 1) {
		const close = value.indexOf(quote, 1);
		if (close !== -1) return value.slice(1, close);
	}
	const hash = value.indexOf(" #");
	return hash === -1 ? value : value.slice(0, hash).trim();
}
function readEnvFileValue(name) {
	let content;
	try {
		content = readFileSync(process.env["AGENTMEMORY_ENV_FILE"] || join(homedir(), ".agentmemory", ".env"), "utf-8");
	} catch {
		return "";
	}
	if (typeof content !== "string") return "";
	let found = "";
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).replace(/^export\s+/, "").trim() !== name) continue;
		found = unquote(trimmed.slice(eq + 1).trim());
	}
	return found;
}
function readEnvFileSecret() {
	return usable(readEnvFileValue(SECRET_KEY));
}
function readSecretFile(path) {
	try {
		return usable(readFileSync(path, "utf-8"));
	} catch {
		return "";
	}
}
function legacyDataDirSecretPaths(env = process.env) {
	const dataDir = env["AGENTMEMORY_DATA_DIR"];
	if (!dataDir) return [];
	const paths = [
		join(dataDir, "secret"),
		join(dataDir, ".hmac"),
		join(dataDir, "..", ".hmac")
	];
	return [...new Set(paths.filter((path) => path !== secretFilePath()))];
}
function readStoredSecret(env = process.env) {
	const canonicalPath = canonicalSecretPath();
	const localPath = secretFilePath();
	const legacyPaths = legacyDataDirSecretPaths(env);
	return readSecretFile(canonicalPath) || (localPath === canonicalPath ? "" : readSecretFile(localPath)) || legacyPaths.map(readSecretFile).find(Boolean) || "";
}
function isLoopbackUrl(url) {
	let hostname;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	const bare = hostname.replace(/^\[|\]$/g, "");
	return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}
function resolveClientSecret(baseUrl, env = process.env) {
	const fromEnv = usable(env[SECRET_KEY]);
	if (fromEnv) return fromEnv;
	if (env.AGENTMEMORY_CREDENTIAL_MODE === "explicit") return "";
	if (!isLoopbackUrl(baseUrl)) return "";
	return readEnvFileSecret() || readStoredSecret(env);
}
function canonicalSecretPath() {
	return join(homedir(), ".agentmemory", "secret");
}
//#endregion
//#region src/hooks/_endpoint.ts
const OPTION_PREFIX = "CLAUDE_PLUGIN_OPTION_";
const DEFAULT_URL = "http://localhost:3111";
function filled(value) {
	const trimmed = value?.trim();
	if (!trimmed || trimmed.startsWith("${") && trimmed.endsWith("}")) return void 0;
	return value;
}
function hookSetting(name, env = process.env) {
	const optionKey = `${OPTION_PREFIX}${name}`;
	const option = filled(env[optionKey])?.trim();
	if (option) return option;
	if (name === "AGENTMEMORY_SECRET" && optionKey in env) return void 0;
	return filled(env[name]);
}
function resolveSettingSecret(url, env = process.env) {
	const secretEnv = { ...env };
	const explicit = hookSetting("AGENTMEMORY_SECRET", env);
	if (explicit === void 0) delete secretEnv["AGENTMEMORY_SECRET"];
	else secretEnv["AGENTMEMORY_SECRET"] = explicit;
	return resolveClientSecret(url, secretEnv);
}
function secretTransportAllowed(url) {
	try {
		return new URL(url).protocol === "https:" || isLoopbackUrl(url);
	} catch {
		return false;
	}
}
function resolveHookEndpoint(env = process.env) {
	const url = hookSetting("AGENTMEMORY_URL", env) || DEFAULT_URL;
	const secret = resolveSettingSecret(url, env);
	const blocked = !secretTransportAllowed(url);
	return {
		url,
		secret: blocked ? "" : secret,
		blocked
	};
}
let blockedNoticeShown = false;
function reportBlockedTransport(endpoint) {
	if (!endpoint.blocked) return false;
	if (!blockedNoticeShown) {
		blockedNoticeShown = true;
		process.stderr.write("[agentmemory] AGENTMEMORY_URL must use HTTPS unless it is a loopback address. Nothing was sent.\n");
	}
	return true;
}
function hookAuthHeaders(endpoint) {
	const h = { "Content-Type": "application/json" };
	if (endpoint.secret) h["Authorization"] = `Bearer ${endpoint.secret}`;
	return h;
}
//#endregion
//#region src/capture/event-id.ts
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const HOST_ID_FIELDS = [
	"event_id",
	"eventId",
	"tool_use_id",
	"toolUseId",
	"tool_call_id",
	"toolCallId",
	"call_id",
	"callId",
	"prompt_id",
	"promptId",
	"message_id",
	"messageId"
];
const HOST_TIME_FIELDS = [
	"timestamp",
	"ts",
	"created_at",
	"createdAt",
	"event_time"
];
function isValidEventId(value) {
	return typeof value === "string" && EVENT_ID_RE.test(value);
}
function stableStringify(value) {
	if (value === void 0) return "null";
	if (value === null || typeof value !== "object") {
		const encoded = JSON.stringify(value);
		return encoded === void 0 ? "null" : encoded;
	}
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const obj = value;
	return `{${Object.keys(obj).filter((k) => obj[k] !== void 0).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}
function hostScalar(host, fields) {
	for (const field of fields) {
		const v = host[field];
		if (typeof v === "string" && v.trim()) return v.trim();
		if (typeof v === "number" && Number.isFinite(v)) return String(v);
	}
}
function digest(parts) {
	return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}
function hasHostIdentity(host) {
	const source = host && typeof host === "object" ? host : {};
	return hostScalar(source, HOST_ID_FIELDS) !== void 0 || hostScalar(source, HOST_TIME_FIELDS) !== void 0;
}
function deriveEventId(hookType, sessionId, host, content) {
	const source = host && typeof host === "object" ? host : {};
	const hostId = hostScalar(source, HOST_ID_FIELDS);
	if (hostId) return `evh_${digest([
		"host",
		sessionId,
		hookType,
		hostId
	])}`;
	return `evc_${digest([
		"content",
		sessionId,
		hookType,
		hostScalar(source, HOST_TIME_FIELDS) ?? "",
		stableStringify(content)
	])}`;
}
//#endregion
//#region src/capture/body-binding.ts
const VERSION = "agentmemory.capture.logical-body.v1";
function canonical(value, budget, level = 0) {
	if (++budget.count > 2e4 || level > 40) throw new Error("Body binding budget exceeded");
	if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value) || Object.is(value, -0) || Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error("Unsupported number");
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		if (Object.keys(value).length !== value.length) throw new Error("Sparse or decorated array");
		return "[" + value.map((v) => canonical(v, budget, level + 1)).join(",") + "]";
	}
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		const obj = value;
		return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonical(obj[k], budget, level + 1)).join(",") + "}";
	}
	throw new Error("Unsupported JSON field");
}
function makeLogicalBodyBinding(payload, eventId) {
	if (!isValidEventId(eventId)) return void 0;
	const { project, sessionId, hookType, cwd, timestamp, data } = payload;
	if (![
		project,
		sessionId,
		hookType,
		cwd,
		timestamp
	].every((v) => typeof v === "string" && v.trim() && !v.includes("\0"))) return void 0;
	try {
		const hash = (s) => createHash("sha256").update(s).digest("hex");
		const key = "cap_" + hash([
			project,
			sessionId,
			eventId
		].join("\0")).slice(0, 40);
		const text = canonical({
			key,
			eventId,
			project,
			sessionId,
			hookType,
			cwd,
			timestamp,
			data
		}, { count: 0 });
		if (Buffer.byteLength(text) > 512 * 1024) return void 0;
		return {
			version: VERSION,
			key,
			sha256: hash(VERSION + "\0" + text)
		};
	} catch {
		return;
	}
}
//#endregion
//#region src/cli-data-dir.ts
function argValue(args, name) {
	const equals = `${name}=`;
	const inline = args.find((arg) => arg.startsWith(equals));
	if (inline) return inline.slice(equals.length);
	const idx = args.indexOf(name);
	if (idx !== -1) return args[idx + 1];
}
function expandHome(pathValue, home) {
	if (pathValue === "~") return home;
	if (pathValue.startsWith("~/") || pathValue.startsWith("~\\")) return join(home, pathValue.slice(2));
	return pathValue;
}
function absoluteDataDir(pathValue, cwd, home) {
	const expanded = expandHome(pathValue, home);
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}
function platformDefaultDataDir(env, home, nodePlatform, useXdg = true) {
	if (nodePlatform === "darwin") return join(home, "Library", "Application Support", "agentmemory");
	if (nodePlatform === "win32") {
		const appData = env["APPDATA"];
		return appData ? join(appData, "agentmemory") : join(home, ".agentmemory");
	}
	const xdgDataHome = env["XDG_DATA_HOME"];
	if (useXdg && xdgDataHome && isAbsolute(xdgDataHome)) return join(xdgDataHome, "agentmemory");
	return join(home, ".local", "share", "agentmemory");
}
function nearestGitParent(pathValue) {
	let current = pathValue;
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return void 0;
		current = parent;
	}
}
function isWithin(parent, child) {
	const pathFromParent = relative(parent, child);
	return pathFromParent === "" || pathFromParent !== ".." && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent);
}
function resolveDataDir(options = {}) {
	const args = options.args ?? process.argv.slice(2);
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const home = options.home ?? homedir();
	const nodePlatform = options.platform ?? platform();
	const parsedInstance = parseInt(argValue(args, "--instance") ?? "0", 10);
	const instance = parsedInstance > 0 && parsedInstance <= 50 ? parsedInstance : 0;
	const forInstance = (dataDir) => instance ? join(dataDir, `instance-${instance}`) : dataDir;
	const flagValue = argValue(args, "--data-dir");
	if (flagValue) return {
		dataDir: forInstance(absoluteDataDir(flagValue, cwd, home)),
		source: "flag"
	};
	const envValue = env["AGENTMEMORY_DATA_DIR"];
	if (envValue) return {
		dataDir: forInstance(absoluteDataDir(envValue, cwd, home)),
		source: "env"
	};
	const legacyDir = resolve(cwd, "data");
	const hasLegacyStore = existsSync(join(legacyDir, "state_store.db")) || existsSync(join(legacyDir, "iii-config.yaml"));
	if (options.adoptLegacy !== false && instance === 0 && hasLegacyStore) return {
		dataDir: legacyDir,
		source: "default"
	};
	const defaultDir = platformDefaultDataDir(env, home, nodePlatform);
	const gitParent = nearestGitParent(cwd);
	if (gitParent && isWithin(gitParent, defaultDir)) {
		const relocated = platformDefaultDataDir(env, home, nodePlatform, false);
		if (relocated !== defaultDir) return {
			dataDir: forInstance(relocated),
			source: "default",
			relocatedFrom: defaultDir
		};
	}
	return {
		dataDir: forInstance(defaultDir),
		source: "default"
	};
}
//#endregion
//#region packaging/windows-codex/hooks/codex-privacy.mjs
const PRIVATE_TAG_TOKEN_RE = /<private(?=\s|>)[^>]*>|<\/private\s*>/gi;
function redactPrivateBlocks(input) {
	const tokens = new RegExp(PRIVATE_TAG_TOKEN_RE.source, PRIVATE_TAG_TOKEN_RE.flags);
	let out = "";
	let cursor = 0;
	let depth = 0;
	for (let match = tokens.exec(input); match; match = tokens.exec(input)) {
		const closing = match[0].startsWith("</");
		if (depth === 0) {
			if (closing) continue;
			out += input.slice(cursor, match.index);
			depth = 1;
		} else if (closing) {
			depth -= 1;
			if (depth === 0) {
				out += "[REDACTED]";
				cursor = match.index + match[0].length;
			}
		} else depth += 1;
	}
	if (depth > 0) return `${out}[REDACTED]`;
	return out + input.slice(cursor);
}
const SECRET_PATTERN_SOURCES = [
	/Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
	/(?<![\p{L}\p{N}\p{M}_])sk-proj-[A-Za-z0-9\-_]{20,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])(?:sk|pk|rk|ak)-[A-Za-z0-9][A-Za-z0-9\-_]{19,}/gu,
	/(?<![\p{L}\p{N}\p{M}_])sk-ant-[A-Za-z0-9\-_]{20,}/gu,
	/gh[pus]_[A-Za-z0-9]{36,}/g,
	/github_pat_[A-Za-z0-9_]{22,}/g,
	/xoxb-[A-Za-z0-9\-]+/g,
	/AKIA[0-9A-Z]{16}/g,
	/AIza[A-Za-z0-9\-_]{35}/g,
	/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/npm_[A-Za-z0-9]{36}/g,
	/glpat-[A-Za-z0-9\-_]{20,}/g,
	/dop_v1_[A-Za-z0-9]{64}/g
];
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@:"'<>]*:[^\s/?#@"'<>]+@/gi;
function stripPrivateData(input) {
	return redactKnownSecrets(redactPrivateBlocks(input));
}
function stripSecrets(input) {
	return redactKnownSecrets(input.replace(/\b(?:api[_-]?key|secret|token|password|credential|auth)\s*[=:]\s*["']?[A-Za-z0-9_/.+\-]{20,}["']?/gi, "[REDACTED_SECRET]"));
}
function redactKnownSecrets(input) {
	let result = input.replace(new RegExp(PRIVATE_KEY_BLOCK_RE.source, PRIVATE_KEY_BLOCK_RE.flags), "[REDACTED_SECRET]");
	result = result.replace(new RegExp(URL_CREDENTIALS_RE.source, URL_CREDENTIALS_RE.flags), "$1[REDACTED_SECRET]@");
	for (const source of SECRET_PATTERN_SOURCES) {
		const pattern = new RegExp(source.source, source.flags);
		result = result.replace(pattern, "[REDACTED_SECRET]");
	}
	return result;
}
//#endregion
//#region src/functions/privacy.ts
function scrubRecord(value, options = {}) {
	const strip = options.strip ?? stripPrivateData;
	if (typeof value === "string") return strip(value);
	if (Array.isArray(value)) return value.map((item) => scrubRecord(item, options));
	if (value !== null && typeof value === "object") {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return value;
		const entries = Object.entries(value).map(([key, item]) => [options.scrubKeys ? strip(key) : key, item]);
		const reserved = new Set(entries.map(([key]) => key));
		const used = /* @__PURE__ */ new Set();
		return Object.fromEntries(entries.map(([key, item]) => {
			let unique = key;
			if (used.has(unique)) {
				let suffix = 2;
				do
					unique = `${key}_${suffix++}`;
				while (reserved.has(unique) || used.has(unique));
			}
			used.add(unique);
			return [unique, scrubRecord(item, options)];
		}));
	}
	return value;
}
function scrubCaptureFields(value) {
	return scrubRecord(value, {
		scrubKeys: true,
		strip: (field) => stripSecrets(stripPrivateData(field))
	});
}
//#endregion
//#region src/capture/spool.ts
const CLIENT_WRITE_AHEAD = "client-write-ahead";
function isLegacyHttpReason(reason) {
	return /^http-[1-4]\d{2}$/.test(reason);
}
function isClientPending(record) {
	return record.reason === "client-write-ahead" || record.reason === "client-delivery-failed" || record.reason === "unreachable" || record.reason === "timeout" || record.reason === "server-error" || record.reason === "http-408" || /^http-2\d{2}$/.test(record.reason) || isLegacyHttpReason(record.reason) && ((record.attempts ?? 0) > 0 || record.legacyReplayUnconfirmed === true);
}
function sendOutcome(status, body, eventId, requireEventEcho = false) {
	if (status === 413) return "rejected";
	if (typeof body === "string") try {
		body = JSON.parse(body);
	} catch {
		return "retry";
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return "retry";
	const reply = body;
	if (eventId !== void 0 && (requireEventEcho && status >= 200 && status < 300 || Object.hasOwn(reply, "eventId")) && reply.eventId !== eventId) return "retry";
	if (status >= 200 && status < 300) {
		if (reply.success === false) return "retry";
		if (reply.status === "duplicate") return "duplicate";
		if (reply.status === "accepted") return status === 200 ? "duplicate" : "delivered";
		if (reply.status === void 0 && typeof reply.observationId === "string" && reply.observationId.trim()) return status === 200 ? "duplicate" : "delivered";
		return "retry";
	}
	return (status === 400 || status === 422) && reply.status === "rejected" && reply.retryable !== true ? "rejected" : "retry";
}
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_AGE_HOURS = 168;
const LOCK_STALE_MS = 1e4;
const DRAIN_LOCK_STALE_MS = 12e4;
const ORPHAN_CLAIM_MS = 12e4;
const LOCK_WAIT_MS = 500;
const WRITE_AHEAD_WAIT_MS = 2e3;
const IMAGE_PLACEHOLDER = "[image dropped from capture spool]";
const BOOT_ID_RE = /^[A-Za-z0-9]{8,64}$/;
const SENT_FILE_RE = /^([A-Za-z0-9]{8,64})-(\d+)(?:-[a-f0-9]{32})?\.jsonl$/;
const SENT_BUCKET_MS = 1e3;
const MAX_DURABLE_AFTER_MS = 61 * 6e4;
function emptyStats() {
	return {
		spooled: 0,
		dropped: 0,
		droppedBytes: 0,
		expired: 0,
		delivered: 0,
		duplicates: 0,
		rejected: 0
	};
}
function positiveInt(raw, fallback) {
	if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
	const n = parseInt(raw.trim(), 10);
	return n > 0 ? n : fallback;
}
function spoolPolicy(env = process.env) {
	const maxBytes = Math.max(MIN_MAX_BYTES, positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES"], DEFAULT_MAX_BYTES));
	const maxAgeHours = positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS"], DEFAULT_MAX_AGE_HOURS);
	return {
		enabled: env["AGENTMEMORY_CAPTURE_SPOOL"] !== "false",
		maxBytes,
		maxAgeMs: maxAgeHours * 36e5,
		maxRecordBytes: Math.min(256 * 1024, Math.floor(maxBytes / 4))
	};
}
function spoolDir(env = process.env) {
	const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
	if (explicit && explicit.trim()) return resolve(explicit.trim());
	return join(resolveDataDir({
		args: [],
		env,
		adoptLegacy: false
	}).dataDir, "capture-spool");
}
function spoolReadDirs(env = process.env) {
	const current = spoolDir(env);
	const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
	if (explicit && explicit.trim()) return [current];
	const legacy = join(resolveDataDir({
		args: [],
		env
	}).dataDir, "capture-spool");
	return legacy !== current && existsSync(legacy) ? [current, legacy] : [current];
}
const LOOPBACK = new Set([
	"localhost",
	"127.0.0.1",
	"::1",
	"[::1]",
	"0.0.0.0"
]);
function spoolTargetName(url) {
	try {
		const u = new URL(url);
		return `${LOOPBACK.has(u.hostname) ? "local" : u.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "_")}-${u.port || (u.protocol === "https:" ? "443" : "80")}`;
	} catch {
		return "local-3111";
	}
}
function spoolPaths(url, dir = spoolDir()) {
	const name = spoolTargetName(url);
	return {
		dir,
		name,
		file: join(dir, `${name}.jsonl`),
		lock: join(dir, `${name}.lock`),
		drainLock: join(dir, `${name}.drain.lock`),
		stats: join(dir, `${name}.stats.json`)
	};
}
function ensureDir(dir) {
	mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	try {
		chmodSync(dir, 448);
	} catch {}
}
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function createLock(path) {
	const fd = openSync(path, "wx", 384);
	try {
		writeSync(fd, `${process.pid}\n`);
	} finally {
		closeSync(fd);
	}
}
function tryLock(path, staleMs) {
	try {
		createLock(path);
		return true;
	} catch (err) {
		if (err.code !== "EEXIST") return false;
	}
	try {
		if (Date.now() - statSync(path).mtimeMs <= staleMs) return false;
		const guard = path + ".reap";
		const gate = openSync(guard, "wx", 384);
		try {
			if (Date.now() - statSync(path).mtimeMs <= staleMs) return false;
			const owner = Number(readFileSync(path, "utf8").trim());
			if (!Number.isSafeInteger(owner) || owner <= 0) return false;
			try {
				process.kill(owner, 0);
				return false;
			} catch (probe) {
				if (probe.code !== "ESRCH") return false;
			}
			unlinkSync(path);
			createLock(path);
			return true;
		} finally {
			closeSync(gate);
			unlinkSync(guard);
		}
	} catch {
		return false;
	}
}
function releaseLock(path) {
	try {
		unlinkSync(path);
	} catch {}
}
function withLock(path, fn, waitMs = LOCK_WAIT_MS) {
	const deadline = Date.now() + waitMs;
	let locked = tryLock(path, LOCK_STALE_MS);
	while (!locked && Date.now() < deadline) {
		sleepSync(5);
		locked = tryLock(path, LOCK_STALE_MS);
	}
	try {
		return fn(locked);
	} finally {
		if (locked) releaseLock(path);
	}
}
function readSpoolStats(paths) {
	try {
		const parsed = JSON.parse(readFileSync(paths.stats, "utf-8"));
		return {
			...emptyStats(),
			...parsed
		};
	} catch {
		return emptyStats();
	}
}
function writeStats(paths, patch) {
	const tmp = `${paths.stats}.${process.pid}.tmp`;
	try {
		const stats = readSpoolStats(paths);
		patch(stats);
		writeFileSync(tmp, JSON.stringify(stats), { mode: 384 });
		renameSync(tmp, paths.stats);
	} catch {
		rmSync(tmp, { force: true });
	}
}
function fileSize(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
function withoutImage(body) {
	const data = body["data"];
	if (!data || typeof data !== "object" || Array.isArray(data)) return body;
	const d = data;
	if (d["image_data"] === void 0) return body;
	return {
		...body,
		data: {
			...d,
			image_data: IMAGE_PLACEHOLDER
		}
	};
}
function parseLines(text) {
	const records = [];
	let corrupt = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const rec = JSON.parse(line);
			if (rec && typeof rec.eventId === "string" && rec.body && typeof rec.body === "object") records.push(rec);
			else corrupt++;
		} catch {
			corrupt++;
		}
	}
	return {
		records,
		corrupt
	};
}
function qualifiedIdentity(rec) {
	const nonempty = (v) => typeof v === "string" && !!v.trim() && !v.includes("\0");
	const { project, sessionId, eventId } = rec.body;
	if (rec.v !== 1 || !nonempty(project) || !nonempty(sessionId) || !nonempty(rec.eventId) || eventId !== void 0 && eventId !== rec.eventId || !Number.isFinite(Date.parse(rec.spooledAt)) || rec.bootId !== void 0 && !BOOT_ID_RE.test(rec.bootId) || rec.storeId !== void 0 && (typeof rec.storeId !== "string" || !/^[0-9a-f]{64}$/.test(rec.storeId))) return null;
	return JSON.stringify([
		project,
		sessionId,
		rec.eventId
	]);
}
function captureWireBody(record) {
	const body = record.body.eventId === void 0 ? {
		...record.body,
		eventId: record.eventId
	} : record.body;
	return record.storeId ? {
		expectedStoreId: record.storeId,
		capture: body
	} : body;
}
function confirmedCaptureStore(record, reply) {
	if (!reply || typeof reply !== "object") return null;
	const outer = reply;
	const disposition = outer.dispositionReceipt !== void 0;
	if (disposition) {
		if (outer.captureReceipt !== void 0 || outer.state !== "completed" || outer.skipped !== true || outer.status !== "accepted" && outer.status !== "duplicate" || outer.observationId !== "" || outer.reason !== "native_source_managed") return null;
		const fields = record.body.data;
		if (!fields || typeof fields.codex_turn_id !== "string" || !fields.codex_turn_id.trim() || fields.codex_turn_id.length > 512 || !(record.body.hookType === "prompt_submit" && typeof fields.prompt === "string" || record.body.hookType === "post_tool_use" && fields.tool_name === "assistant_response")) return null;
	} else if (outer.skipped === true || outer.observationId === "" || outer.reason === "native_source_managed") return null;
	const proof = disposition ? outer.dispositionReceipt : outer.captureReceipt;
	if (disposition && proof?.disposition !== "native_source_managed") return null;
	if (outer.eventId !== record.eventId || !proof || typeof proof !== "object" || proof.version !== 1 || proof.durability !== "file-flush-v1" || typeof proof.storeId !== "string" || !/^[0-9a-f]{64}$/.test(proof.storeId) || record.storeId !== void 0 && proof.storeId !== record.storeId || proof.project !== record.body.project || proof.sessionId !== record.body.sessionId || proof.eventId !== record.eventId || record.body.eventId !== void 0 && record.body.eventId !== record.eventId) return null;
	const binding = makeLogicalBodyBinding({
		...record.body,
		data: scrubRecord(record.body.data)
	}, record.eventId);
	return binding && proof.bodyDigest === binding.sha256 ? proof.storeId : null;
}
function canonicalBody(value) {
	if (Array.isArray(value)) return "[" + value.map(canonicalBody).join(",") + "]";
	if (value && typeof value === "object") {
		const object = value;
		return "{" + Object.keys(object).sort().map((key) => JSON.stringify(key) + ":" + canonicalBody(object[key])).join(",") + "}";
	}
	return JSON.stringify(value);
}
function readDrainSource(file) {
	return decodeDrainSource(readFileSync(file));
}
function decodeDrainSource(bytes) {
	const text = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true
	}).decode(bytes);
	if (text && !text.endsWith("\n")) return {
		records: [],
		corrupt: 1
	};
	const out = parseLines(text);
	const raw = text.split("\n").filter((line) => line.trim());
	if (out.corrupt || raw.length !== out.records.length || out.records.some((record, i) => Array.isArray(record.body) || JSON.stringify(record) !== raw[i] || !qualifiedIdentity(record))) return {
		records: out.records,
		corrupt: Math.max(1, out.corrupt)
	};
	return out;
}
function isExpired(rec, policy, now) {
	if (rec.bootId !== void 0 || isClientPending(rec)) return false;
	const at = Date.parse(rec.spooledAt);
	return Number.isFinite(at) && now - at > policy.maxAgeMs;
}
function serialize(records) {
	return records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
}
function rewriteLocked(paths, records, target = paths.file) {
	const tmp = `${target}.${process.pid}.tmp`;
	const fd = openSync(tmp, "w", 384);
	try {
		const text = serialize(records);
		if (writeSync(fd, text) !== Buffer.byteLength(text)) throw Error("SPOOL_SHORT_WRITE");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		renameSync(tmp, target);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}
function pruneExpiredLocked(paths, policy) {
	if (!existsSync(paths.file)) return 0;
	const { records, corrupt } = readDrainSource(paths.file);
	if (corrupt) return 0;
	const now = Date.now();
	const kept = records.filter((r) => !isExpired(r, policy, now));
	const expired = records.length - kept.length;
	if (expired > 0) rewriteLocked(paths, kept);
	return expired;
}
function scrubSpoolBody(body) {
	const serialized = JSON.parse(JSON.stringify(body));
	const { data, ...metadata } = serialized;
	const clean = scrubRecord(metadata, { scrubKeys: true });
	if (Object.hasOwn(serialized, "data")) clean.data = scrubCaptureFields(data);
	return clean;
}
function appendSpool(url, eventId, body, reason, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	if (!policy.enabled) return {
		spooled: false,
		dropped: "disabled"
	};
	const paths = spoolPaths(url, options.dir);
	const note = (dropReason, bytes) => {
		writeStats(paths, (s) => {
			s.dropped++;
			s.droppedBytes += bytes;
			s.lastDropAt = (/* @__PURE__ */ new Date()).toISOString();
			s.lastDropReason = dropReason;
		});
		return {
			spooled: false,
			dropped: dropReason
		};
	};
	try {
		ensureDir(paths.dir);
		const record = {
			v: 1,
			eventId,
			spooledAt: (/* @__PURE__ */ new Date()).toISOString(),
			reason,
			attempts: options.attempts ?? 0,
			...options.storeId ? { storeId: options.storeId } : {},
			body: scrubSpoolBody(body)
		};
		if (reason === "client-write-ahead" && (!qualifiedIdentity(record) || record.body.eventId !== eventId)) return note("error", 0);
		let line = JSON.stringify(record) + "\n";
		if (Buffer.byteLength(line) > policy.maxRecordBytes) {
			record.body = withoutImage(record.body);
			line = JSON.stringify(record) + "\n";
		}
		const bytes = Buffer.byteLength(line);
		if (bytes > policy.maxRecordBytes) return note("too-large", bytes);
		return withLock(paths.lock, (locked) => {
			if (!locked) return note("error", bytes);
			let expired = 0;
			if (heldBytes(paths) + bytes > policy.maxBytes) {
				expired = pruneExpiredLocked(paths, policy);
				if (heldBytes(paths) + bytes > policy.maxBytes) {
					if (expired) writeStats(paths, (s) => void (s.expired += expired));
					return note("full", bytes);
				}
			}
			let claim;
			if (reason === "client-write-ahead") claim = publishRequeue(paths, [record]);
			else {
				const fd = openSync(paths.file, "a", 384);
				try {
					if (writeSync(fd, line) !== bytes) throw new Error("SPOOL_SHORT_WRITE");
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
			}
			writeStats(paths, (s) => {
				s.spooled++;
				s.expired += expired;
				s.lastSpooledAt = record.spooledAt;
				s.lastSpoolReason = reason;
			});
			return {
				spooled: true,
				...claim ? { claim } : {}
			};
		}, reason === "client-write-ahead" ? WRITE_AHEAD_WAIT_MS : LOCK_WAIT_MS);
	} catch {
		return {
			spooled: false,
			dropped: "error"
		};
	}
}
function listSent(paths) {
	const segments = [];
	let entries;
	try {
		entries = readdirSync(paths.dir);
	} catch {
		return segments;
	}
	const prefix = `${paths.name}.sent-`;
	for (const entry of entries) {
		if (!entry.startsWith(prefix)) continue;
		const match = entry.slice(prefix.length).match(SENT_FILE_RE);
		if (!match) continue;
		const file = join(paths.dir, entry);
		segments.push({
			file,
			bootId: match[1],
			dueAt: Number(match[2]),
			bytes: fileSize(file)
		});
	}
	return segments;
}
function listClaims(paths) {
	const claims = [];
	let entries;
	try {
		entries = readdirSync(paths.dir);
	} catch {
		return claims;
	}
	const prefix = `${paths.name}.draining-`;
	for (const entry of entries) {
		if (!entry.startsWith(prefix) || !entry.endsWith(".jsonl")) continue;
		const file = join(paths.dir, entry);
		try {
			const stat = statSync(file);
			claims.push({
				file,
				bytes: stat.size,
				mtimeMs: stat.mtimeMs
			});
		} catch {}
	}
	return claims;
}
const drainingClaims = /* @__PURE__ */ new Map();
function refusedFiles(paths) {
	const prefix = paths.name + ".refused-";
	return readdirSync(paths.dir).filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl")).map((name) => join(paths.dir, name));
}
function heldBytes(paths, transferring) {
	const prefix = paths.name + ".";
	for (let attempt = 0;; attempt++) {
		const entries = readdirSync(paths.dir);
		let total = 0;
		try {
			for (const entry of entries) {
				if (!entry.startsWith(prefix)) continue;
				const suffix = entry.slice(prefix.length);
				const claim = suffix.startsWith("draining-") && suffix.endsWith(".jsonl");
				const pending = /^retained-pending-[a-f0-9]{32}\.bin$/.test(suffix);
				const sent = suffix.startsWith("sent-") && SENT_FILE_RE.test(suffix.slice(5));
				const refused = suffix.startsWith("refused-") && suffix.endsWith(".jsonl");
				if (suffix !== "jsonl" && !claim && !pending && !sent && !refused) continue;
				const file = join(paths.dir, entry);
				if (claim && transferring?.has(file)) continue;
				const stat = statSync(file);
				if (!stat.isFile()) throw new Error("SPOOL_INVALID_CAPACITY_ENTRY");
				total += stat.size;
			}
			return total;
		} catch (err) {
			if (err.code !== "ENOENT" || attempt >= 2) throw err;
		}
	}
}
function parseSentMark(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const bootId = body["bootId"];
	const after = body["durableAfterMs"];
	if (typeof bootId !== "string" || !BOOT_ID_RE.test(bootId)) return null;
	if (typeof after !== "number" || !Number.isFinite(after) || after < 0) return null;
	return {
		bootId,
		durableAfterMs: Math.min(Math.ceil(after), MAX_DURABLE_AFTER_MS)
	};
}
function shouldRetryMissingSentMark(status, body) {
	if (status === 202 || !body || typeof body !== "object" || Array.isArray(body)) return true;
	return [
		"bootId",
		"durableAfterMs",
		"acceptedAt"
	].some((key) => Object.hasOwn(body, key));
}
function retainSentOutcome(url, eventId, body, mark, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
	const paths = spoolPaths(url, options.dir);
	const now = options.now ?? Date.now();
	try {
		ensureDir(paths.dir);
		const record = {
			v: 1,
			eventId,
			spooledAt: new Date(now).toISOString(),
			reason: "sent",
			attempts: 0,
			body: scrubSpoolBody(body),
			bootId: mark.bootId
		};
		let line = JSON.stringify(record) + "\n";
		if (Buffer.byteLength(line) > policy.maxRecordBytes) {
			record.body = withoutImage(record.body);
			line = JSON.stringify(record) + "\n";
		}
		const bytes = Buffer.byteLength(line);
		if (bytes > policy.maxRecordBytes) return "skipped";
		const dueAt = Math.ceil((now + mark.durableAfterMs) / SENT_BUCKET_MS) * SENT_BUCKET_MS;
		return withLock(paths.lock, (locked) => {
			if (!locked || heldBytes(paths, drainingClaims.get(paths.file)) + bytes > policy.maxBytes) return "failed";
			const id = randomUUID().replace(/-/g, "");
			const pending = join(paths.dir, `${paths.name}.retained-pending-${id}.bin`);
			const file = join(paths.dir, `${paths.name}.sent-${mark.bootId}-${dueAt}-${id}.jsonl`);
			const fd = openSync(pending, "wx", 384);
			try {
				if (writeSync(fd, line) !== bytes) return "failed";
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			linkSync(pending, file);
			try {
				unlinkSync(pending);
			} catch {}
			return "retained";
		});
	} catch {
		return "failed";
	}
}
function retainReplay(url, eventId, body, mark, outcome, dir) {
	const policy = spoolPolicy();
	if (!policy.enabled) return "retry";
	const retained = retainSentOutcome(url, eventId, body, mark, {
		dir,
		policy
	});
	if (retained === "retained") return { retained: outcome };
	return retained === "skipped" ? "defer-record" : "retry";
}
function reconcileSent(url, bootId, options = {}) {
	const result = {
		released: 0,
		requeued: 0
	};
	if (!(options.policy ?? spoolPolicy()).enabled) return result;
	const paths = spoolPaths(url, options.dir);
	const now = options.now ?? Date.now();
	for (const seg of listSent(paths)) {
		if (seg.bootId === bootId) {
			if (seg.dueAt <= now) result.heldDue = (result.heldDue ?? 0) + 1;
			continue;
		}
		const target = join(paths.dir, `${paths.name}.draining-${process.pid}-${now}-${randomUUID()}.jsonl`);
		try {
			withLock(paths.lock, (locked) => {
				if (!locked) throw Error("SPOOL_LOCK_BUSY");
				renameSync(seg.file, target);
			});
		} catch {
			result.requeueFailed = (result.requeueFailed ?? 0) + 1;
			continue;
		}
		try {
			utimesSync(target, 0, 0);
		} catch {}
		result.requeued++;
	}
	return result;
}
function claimFiles(paths, recovered, only) {
	const claimed = [];
	for (const { file } of eligibleClaims(paths)) {
		if (only && file !== only) continue;
		if (file.endsWith("-ready-requeue.jsonl")) {
			const acquired = join(paths.dir, `${paths.name}.draining-${process.pid}-${Date.now()}-${randomUUID()}.jsonl`);
			renameSync(file, acquired);
			claimed.push(acquired);
		} else {
			recovered.add(file);
			claimed.push(file);
		}
	}
	if (only) return claimed;
	if (fileSize(paths.file) > 0) {
		const target = join(paths.dir, `${paths.name}.draining-${process.pid}-${Date.now()}.jsonl`);
		withLock(paths.lock, (locked) => {
			if (!locked) return;
			try {
				renameSync(paths.file, target);
				claimed.push(target);
			} catch {}
		});
	}
	return claimed;
}
function publishRequeue(paths, leftover, refused = false) {
	if (leftover.length === 0) return;
	const id = randomUUID().replace(/-/g, "");
	const pending = join(paths.dir, `${paths.name}.retained-pending-${id}.bin`);
	const tag = leftover.some((row) => isLegacyHttpReason(row.reason) && !isClientPending(row)) ? "-ready" : "";
	const target = join(paths.dir, refused ? `${paths.name}.refused-${id}.jsonl` : `${paths.name}.draining-${process.pid}-${Date.now()}-${id}${tag}-requeue.jsonl`);
	const fd = openSync(pending, "wx", 384);
	try {
		const bytes = serialize(leftover);
		if (writeSync(fd, bytes) !== Buffer.byteLength(bytes)) throw new Error("REQUEUE_SHORT_WRITE");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	utimesSync(pending, 0, 0);
	linkSync(pending, target);
	try {
		unlinkSync(pending);
	} catch {}
	return target;
}
function eligibleClaims(paths, now = Date.now()) {
	return listClaims(paths).filter((claim) => now - claim.mtimeMs > ORPHAN_CLAIM_MS);
}
async function confirmRetainedSpool(url, prove, options = {}) {
	const result = {
		checked: 0,
		released: 0,
		cursor: options.cursor,
		held: false
	};
	const paths = spoolPaths(url, options.dir);
	if (!spoolPolicy().enabled || !existsSync(paths.dir)) return result;
	const identity = options.guardPhysicalPath ? spoolDirectoryIdentity(paths.dir) : null;
	const sameDirectory = () => !options.guardPhysicalPath || identity !== null && spoolDirectoryIdentity(paths.dir) === identity;
	if (!sameDirectory() || !tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return result;
	const now = Date.now(), until = now + (options.deadlineMs ?? 600);
	const limit = options.maxRecords ?? 8;
	try {
		const due = listSent(paths).filter((seg) => seg.dueAt <= now).sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
		const saved = options.useSavedProgress ? readSpoolStats(paths).retainedProgress : void 0;
		if (saved && !options.ignoreBackoff && saved.retryAfter > now) return result;
		const cursor = options.cursor ?? (saved && typeof saved.file === "string" && basename(saved.file) === saved.file && Number.isSafeInteger(saved.nextRow) && saved.nextRow >= 0 ? {
			file: join(paths.dir, saved.file),
			nextRow: saved.nextRow
		} : void 0);
		const next = cursor ? due.findIndex((seg) => seg.file > cursor.file || seg.file === cursor.file && cursor.nextRow > 0) : 0;
		const ordered = next > 0 ? [...due.slice(next), ...due.slice(0, next)] : due;
		for (const seg of ordered) {
			if (result.checked >= limit || Date.now() > until) break;
			result.cursor = {
				file: seg.file,
				nextRow: 0
			};
			if (!sameDirectory()) {
				result.held = true;
				break;
			}
			const bytes = readFileSync(seg.file);
			const { records, corrupt } = decodeDrainSource(bytes);
			if (corrupt || !records.length || records.some((rec) => rec.bootId !== seg.bootId)) {
				result.held = true;
				continue;
			}
			const first = cursor?.file === seg.file ? Math.min(cursor.nextRow, records.length) : 0;
			const remaining = records.slice(0, first);
			let index = first;
			for (; index < records.length && result.checked < limit && Date.now() <= until; index++) {
				const rec = records[index];
				result.checked++;
				const proof = await prove(rec);
				if (typeof proof !== "object" || !("confirmed" in proof) || !sameDirectory()) remaining.push(rec);
			}
			const partial = index < records.length;
			const nextAfterCompaction = remaining.length;
			if (partial) result.cursor.nextRow = index;
			for (let i = index; i < records.length; i++) remaining.push(records[i]);
			if (remaining.length === records.length) {
				result.held = true;
				continue;
			}
			if (withLock(paths.lock, (locked) => {
				if (!locked || !sameDirectory() || !readFileSync(seg.file).equals(bytes)) return false;
				if (remaining.length) rewriteLocked(paths, remaining, seg.file);
				else unlinkSync(seg.file);
				return true;
			})) {
				result.released += records.length - remaining.length;
				if (partial) result.cursor.nextRow = nextAfterCompaction;
			} else result.held = true;
		}
		return result;
	} catch {
		result.held = true;
		return result;
	} finally {
		if (sameDirectory()) try {
			const cursor = result.cursor;
			if (options.useSavedProgress && cursor && (result.checked || result.held)) withLock(paths.lock, (locked) => {
				if (locked) writeStats(paths, (stats) => {
					stats.retainedProgress = {
						file: basename(cursor.file),
						nextRow: cursor.nextRow,
						retryAfter: result.held && !result.released ? Date.now() + 6e5 : 0
					};
				});
			});
		} finally {
			releaseLock(paths.drainLock);
		}
	}
}
function spoolHasDueRetained(url, dir) {
	const paths = spoolPaths(url, dir);
	const now = Date.now();
	if ((readSpoolStats(paths).retainedProgress?.retryAfter ?? 0) > now) return false;
	return listSent(paths).some((segment) => segment.dueAt <= now);
}
function spoolHasRecords(url, dir) {
	const paths = spoolPaths(url, dir);
	return fileSize(paths.file) > 0 || eligibleClaims(paths).length > 0;
}
function drainInProgress(url, dir) {
	const paths = spoolPaths(url, dir);
	try {
		return Date.now() - statSync(paths.drainLock).mtimeMs < DRAIN_LOCK_STALE_MS;
	} catch {
		return false;
	}
}
function spoolDirectoryIdentity(path) {
	try {
		const s = statSync(path, { bigint: true });
		return s.isDirectory() && s.ino !== 0n ? `${s.dev}:${s.ino}` : null;
	} catch {
		return null;
	}
}
async function drainSpool(url, send, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	const result = {
		claimed: 0,
		delivered: 0,
		duplicates: 0,
		rejected: 0,
		expired: 0,
		corrupt: 0,
		unreadable: 0,
		remaining: 0
	};
	if (!policy.enabled) return {
		...result,
		skipped: "disabled"
	};
	const paths = spoolPaths(url, options.dir);
	if (!existsSync(paths.dir)) return {
		...result,
		skipped: "empty"
	};
	const identity = options.guardPhysicalPath ? spoolDirectoryIdentity(paths.dir) : null;
	const sameDirectory = () => !options.guardPhysicalPath || identity !== null && spoolDirectoryIdentity(paths.dir) === identity;
	const holdDirectory = () => ({
		...result,
		held: "directory-changed",
		error: "directory-changed"
	});
	if (!sameDirectory()) return holdDirectory();
	try {
		ensureDir(paths.dir);
	} catch {}
	if (!tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return {
		...result,
		skipped: "locked"
	};
	try {
		const recovered = /* @__PURE__ */ new Set();
		const records = [];
		const hold = (code) => {
			result.held = code;
			result.error = code;
			writeStats(paths, (s) => {
				s.lastDrainAt = (/* @__PURE__ */ new Date()).toISOString();
				s.lastDrainRemaining = result.remaining;
				s.lastDrainError = code;
				s.lastDrainUnreadable = result.unreadable;
			});
			return result;
		};
		let files;
		try {
			files = claimFiles(paths, recovered, options.claim);
		} catch {
			result.unreadable++;
			return hold("source-invalid");
		}
		if (files.length === 0) return {
			...result,
			skipped: "empty"
		};
		for (const file of files) try {
			const parsed = readDrainSource(file);
			for (const row of parsed.records) {
				if (recovered.has(file) && isLegacyHttpReason(row.reason)) row.legacyReplayUnconfirmed = true;
				records.push(row);
			}
			result.corrupt += parsed.corrupt;
		} catch {
			result.unreadable++;
		}
		result.claimed = records.length;
		result.remaining = records.length;
		if (result.unreadable || result.corrupt) return hold("source-invalid");
		drainingClaims.set(paths.file, new Set(files));
		const bodies = /* @__PURE__ */ new Map();
		const stores = /* @__PURE__ */ new Map();
		for (const rec of records) {
			const key = qualifiedIdentity(rec);
			try {
				const body = canonicalBody(rec.body);
				if (bodies.has(key) && bodies.get(key) !== body) return hold("body-conflict");
				if (rec.storeId) {
					if (stores.has(key) && stores.get(key) !== rec.storeId) return hold("body-conflict");
					stores.set(key, rec.storeId);
				}
				bodies.set(key, body);
			} catch {
				result.corrupt++;
				return hold("source-invalid");
			}
		}
		const protectedKeys = new Set(records.filter((rec) => rec.bootId !== void 0 || isClientPending(rec)).map((rec) => qualifiedIdentity(rec)));
		const seen = /* @__PURE__ */ new Set();
		const now = Date.now();
		const deadline = options.deadlineMs ? now + options.deadlineMs : Number.POSITIVE_INFINITY;
		const maxRecords = options.maxRecords ?? Number.POSITIVE_INFINITY;
		const leftover = [];
		const refused = [];
		let stopped = false;
		let processed = 0;
		for (const rec of records) {
			if (isExpired(rec, policy, now)) {
				result.expired++;
				continue;
			}
			const key = qualifiedIdentity(rec);
			if (seen.has(key) || !rec.storeId && stores.has(key) || rec.bootId === void 0 && !isClientPending(rec) && protectedKeys.has(key)) {
				result.duplicates++;
				continue;
			}
			seen.add(key);
			if (stopped || processed >= maxRecords || Date.now() > deadline) {
				leftover.push(rec);
				continue;
			}
			processed++;
			let outcome;
			try {
				outcome = await send(rec);
			} catch (err) {
				outcome = "retry";
				result.error = err instanceof Error ? err.message : String(err);
			}
			if (!sameDirectory()) return holdDirectory();
			if (outcome === "stop-before-send") {
				stopped = true;
				leftover.push(rec);
				continue;
			}
			if (outcome === "state-binding-changed") return {
				...result,
				held: outcome,
				error: outcome
			};
			if (typeof outcome === "object") if (("confirmed" in outcome ? outcome.confirmed : outcome.retained) === "delivered") result.delivered++;
			else result.duplicates++;
			else if (outcome === "delivered" && !isClientPending(rec)) result.delivered++;
			else if (outcome === "duplicate" && !isClientPending(rec)) result.duplicates++;
			else if (outcome === "rejected" && rec.bootId === void 0) {
				if (isClientPending(rec)) refused.push(rec);
				result.rejected++;
			} else {
				stopped = outcome !== "defer-record";
				leftover.push({
					...rec,
					attempts: (rec.attempts ?? 0) + 1
				});
			}
		}
		result.remaining = leftover.length;
		try {
			publishRequeue(paths, refused, true);
			publishRequeue(paths, leftover);
		} catch {
			result.remaining = records.length;
			return hold("requeue-failed");
		}
		for (const file of files) try {
			unlinkSync(file);
		} catch {}
		writeStats(paths, (s) => {
			s.delivered += result.delivered;
			s.duplicates += result.duplicates;
			s.rejected += result.rejected;
			s.expired += result.expired;
			s.lastDrainAt = (/* @__PURE__ */ new Date()).toISOString();
			s.lastDrainDelivered = result.delivered;
			s.lastDrainDuplicates = result.duplicates;
			s.lastDrainRejected = result.rejected;
			s.lastDrainRemaining = result.remaining;
			s.lastDrainUnreadable = result.unreadable;
			if (result.error) s.lastDrainError = result.error;
			else delete s.lastDrainError;
		});
		return result;
	} finally {
		drainingClaims.delete(paths.file);
		if (sameDirectory()) releaseLock(paths.drainLock);
	}
}
function spoolSummary(url, options = {}) {
	const policy = options.policy ?? spoolPolicy();
	const paths = spoolPaths(url, options.dir);
	let records = 0;
	let bytes = 0;
	let oldestAt = null;
	let unreadable = 0;
	const noteError = (err) => {
		if (err?.code !== "ENOENT") unreadable++;
	};
	try {
		readdirSync(paths.dir);
	} catch (err) {
		noteError(err);
	}
	const files = [paths.file, ...listClaims(paths).map((claim) => claim.file)];
	for (const file of files) {
		let text;
		try {
			text = readFileSync(file, "utf-8");
		} catch (err) {
			noteError(err);
			continue;
		}
		bytes += Buffer.byteLength(text);
		for (const rec of parseLines(text).records) {
			records++;
			if (!oldestAt || rec.spooledAt < oldestAt) oldestAt = rec.spooledAt;
		}
	}
	let retained = 0;
	let retainedBytes = 0;
	for (const seg of listSent(paths)) try {
		const text = readFileSync(seg.file, "utf-8");
		retainedBytes += Buffer.byteLength(text);
		retained += parseLines(text).records.length;
	} catch {}
	let refused = 0, heldRefusedBytes = 0;
	try {
		for (const file of refusedFiles(paths)) {
			const text = readFileSync(file, "utf8");
			refused += parseLines(text).records.length;
			heldRefusedBytes += Buffer.byteLength(text);
		}
	} catch (err) {
		noteError(err);
	}
	return {
		enabled: policy.enabled,
		path: paths.file,
		refused,
		refusedBytes: heldRefusedBytes,
		records,
		bytes,
		oldestAt,
		retained,
		retainedBytes,
		unreadable,
		maxBytes: policy.maxBytes,
		maxAgeHours: Math.round(policy.maxAgeMs / 36e5),
		stats: readSpoolStats(paths)
	};
}
//#endregion
//#region src/capture/client.ts
function cleanCapture(value) {
	if (typeof value === "string") try {
		return JSON.stringify(cleanCapture(JSON.parse(value)));
	} catch {
		return stripPrivateData(value);
	}
	if (Array.isArray(value)) return value.map(cleanCapture);
	if (value && typeof value === "object") return scrubRecord(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /(?:password|passwd|secret|token|credential|authorization|apikey|secretkey|privatekey|accesskey)$/i.test(key.replace(/[_-]/g, "")) ? "[REDACTED_SECRET]" : cleanCapture(item)])), { scrubKeys: true });
	return value;
}
function createCapture(url, post, options = {}) {
	const pending = /* @__PURE__ */ new Set();
	let draining;
	let timer;
	let stopped = false;
	let error;
	let observedStore;
	async function send(record, proofOnly = false) {
		let result;
		try {
			result = await post(captureWireBody(record));
		} catch {
			return "retry";
		}
		if (record.storeId && (result.status === 400 || result.status === 503)) return "defer-record";
		const guarded = isClientPending(record) || record.bootId !== void 0;
		const outcome = sendOutcome(result.status, result.body, record.eventId, guarded);
		if (outcome === "delivered" || outcome === "duplicate") {
			const storeId = confirmedCaptureStore(record, result.body);
			if (storeId) {
				observedStore = storeId;
				nextRetainedCheck = 0;
				return {
					confirmed: outcome,
					storeId
				};
			}
			if (proofOnly || record.storeId) return "defer-record";
			const mark = parseSentMark(result.body);
			if (mark) {
				if (options.onBoot) options.onBoot(mark.bootId);
				else reconcileSent(url, mark.bootId);
				return retainReplay(url, record.eventId, record.body, mark, outcome, options.retentionDir);
			}
			if (shouldRetryMissingSentMark(result.status, result.body)) return "retry";
			if (guarded) return "defer-record";
		}
		return outcome;
	}
	function track(work) {
		const safe = work.catch(() => {
			error = "Capture spool is unavailable; check disk space and permissions.";
		});
		pending.add(safe);
		safe.finally(() => pending.delete(safe));
		return safe;
	}
	let enqueuedDuringDrain = false;
	let nextRetainedCheck = 0;
	let retainedCursor;
	let retainedCheck;
	function replay() {
		if (stopped || draining || !spoolPolicy().enabled) return draining;
		draining = track((async () => {
			do {
				enqueuedDuringDrain = false;
				const result = await drainSpool(url, send, {
					maxRecords: 100,
					deadlineMs: 600
				});
				if (Date.now() >= nextRetainedCheck) {
					const checked = await confirmRetainedSpool(url, (record) => send(record, true), {
						cursor: retainedCursor,
						useSavedProgress: true,
						ignoreBackoff: observedStore !== void 0,
						maxRecords: observedStore ? 8 : 1
					});
					retainedCursor = checked.cursor;
					if (checked.checked || checked.held) retainedCheck = {
						checked: checked.checked,
						released: checked.released,
						held: checked.held
					};
					if (checked.held && !checked.released) nextRetainedCheck = Date.now() + 10 * 6e4;
				}
				if (result.rejected) error = "Capture was rejected; check the daemon URL and retained refusal.";
			} while (enqueuedDuringDrain && !stopped);
		})()).finally(() => {
			draining = void 0;
			if (enqueuedDuringDrain && !stopped) replay();
		});
		return draining;
	}
	function prepare(body) {
		try {
			const clean = Object.hasOwn(body, "data") ? {
				...body,
				data: cleanCapture(body.data)
			} : body;
			if (!spoolPolicy().enabled) {
				const wire = scrubSpoolBody(clean);
				if (wire.eventId !== body.eventId) return { mode: "dropped" };
				return {
					mode: "online",
					body: wire
				};
			}
			const saved = appendSpool(url, body.eventId, clean, CLIENT_WRITE_AHEAD, { storeId: observedStore });
			if (saved.spooled && saved.claim) return {
				mode: "queued",
				claim: saved.claim
			};
		} catch {}
		error = "Capture could not be queued; check /agentmemory-status.";
		return { mode: "dropped" };
	}
	async function online(body) {
		try {
			const reply = await post(body);
			const outcome = sendOutcome(reply.status, reply.body, body.eventId);
			if (outcome === "delivered" || outcome === "duplicate") return outcome;
			if (outcome === "rejected") {
				error = "Capture rejected; capture spool is disabled.";
				return outcome;
			}
		} catch {}
		error = "Capture delivery unconfirmed; capture spool is disabled.";
		return "dropped";
	}
	let directTail = Promise.resolve();
	function deliverPrepared(prepared) {
		if (prepared.mode === "dropped") return Promise.resolve("dropped");
		if (prepared.mode === "online") return online(prepared.body);
		const action = async () => {
			if (draining) await draining;
			const result = await drainSpool(url, send, { claim: prepared.claim });
			if (result.held || result.remaining || result.skipped) return "spooled";
			if (result.duplicates) return "duplicate";
			if (result.delivered) return "delivered";
			return result.rejected ? "rejected" : "spooled";
		};
		const work = directTail.then(action);
		directTail = work.then(() => {}, () => {});
		return work;
	}
	return {
		prepare,
		deliverPrepared,
		sendRecord: send,
		hasConfirmedStore: () => observedStore !== void 0,
		enqueue(body) {
			const prepared = prepare(body);
			if (prepared.mode === "online") {
				track(online(prepared.body));
				return;
			}
			if (prepared.mode === "dropped") {
				replay();
				return;
			}
			if (draining) enqueuedDuringDrain = true;
			else replay();
		},
		start() {
			stopped = false;
			if (!timer) {
				timer = setInterval(replay, 1e4);
				timer.unref();
			}
			replay();
		},
		replay,
		async flush() {
			await Promise.allSettled([...pending]);
			await replay();
		},
		stop() {
			stopped = true;
			clearInterval(timer);
			timer = void 0;
		},
		status() {
			return {
				...spoolSummary(url),
				error,
				retainedCheck
			};
		}
	};
}
//#endregion
//#region src/hooks/_capture.ts
const ENDPOINT = resolveHookEndpoint();
const REST_URL = ENDPOINT.url;
const DRAIN_CHILD_ENV = "AGENTMEMORY_CAPTURE_DRAIN_CHILD";
const DRAIN_MAX_RECORDS = 500;
const DRAIN_DEADLINE_MS = 2e4;
const DRAIN_REQUEST_TIMEOUT_MS = 5e3;
function authHeaders() {
	return hookAuthHeaders(ENDPOINT);
}
function transportBlocked() {
	return reportBlockedTransport(ENDPOINT);
}
function withEventId(body, host, content, options = {}) {
	const source = options.stable || hasHostIdentity(host) ? host : {
		...host,
		timestamp: body.timestamp
	};
	return {
		...body,
		eventId: deriveEventId(body.hookType, body.sessionId, source, content ?? body.data)
	};
}
function hookCapture(timeoutMs, signal) {
	return createCapture(REST_URL, async (body) => {
		if (transportBlocked()) throw new Error("insecure transport");
		const response = await fetch(`${REST_URL}/agentmemory/observe`, {
			method: "POST",
			redirect: "error",
			headers: authHeaders(),
			body: JSON.stringify(body),
			signal: signal ?? AbortSignal.timeout(timeoutMs)
		});
		return {
			status: response.status,
			body: await response.json().catch(() => null)
		};
	}, { onBoot(bootId) {
		for (const dir of spoolReadDirs()) reconcileSent(REST_URL, bootId, { dir });
	} });
}
function startDrainChild() {
	if (process.env[DRAIN_CHILD_ENV] === "1") return;
	if (!process.argv[1] || drainInProgress(REST_URL)) return;
	try {
		const child = spawn(process.execPath, [process.argv[1]], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: {
				...process.env,
				[DRAIN_CHILD_ENV]: "1"
			}
		});
		child.on("error", () => {});
		child.unref();
	} catch {}
}
async function captureObservations(bodies, timeoutMs) {
	if (transportBlocked()) return bodies.map(() => "dropped");
	const budget = AbortSignal.timeout(timeoutMs);
	const sender = hookCapture(timeoutMs, budget);
	const prepared = bodies.map((body) => sender.prepare({
		...body,
		eventId: body.eventId ?? deriveEventId(body.hookType, body.sessionId, null, body.data)
	}));
	if (!spoolPolicy().enabled) return Promise.all(prepared.map((item) => sender.deliverPrepared(item)));
	const outcomes = [];
	for (const item of prepared) outcomes.push(item.mode === "queued" && budget.aborted ? "spooled" : await sender.deliverPrepared(item));
	const accepted = outcomes.some((outcome) => outcome === "delivered" || outcome === "duplicate");
	const checkRetained = sender.hasConfirmedStore() || prepared.some((item) => item.mode === "dropped");
	if (spoolReadDirs().some((dir) => accepted && spoolHasRecords(REST_URL, dir) || checkRetained && spoolHasDueRetained(REST_URL, dir))) startDrainChild();
	return outcomes;
}
async function captureObservation(body, timeoutMs) {
	const [outcome] = await captureObservations([body], timeoutMs);
	return outcome;
}
function isDrainChild() {
	return process.env[DRAIN_CHILD_ENV] === "1";
}
async function runDrainChild() {
	if (!spoolPolicy().enabled) return;
	const sender = hookCapture(DRAIN_REQUEST_TIMEOUT_MS);
	for (const dir of spoolReadDirs()) {
		await drainSpool(REST_URL, sender.sendRecord, {
			dir,
			maxRecords: DRAIN_MAX_RECORDS,
			deadlineMs: DRAIN_DEADLINE_MS
		}).catch(() => void 0);
		if (spoolHasDueRetained(REST_URL, dir)) await confirmRetainedSpool(REST_URL, (row) => sender.sendRecord(row, true), {
			dir,
			useSavedProgress: true
		});
	}
}
//#endregion
export { REST_URL, authHeaders, captureObservation, captureObservations, isDrainChild, runDrainChild, stripPrivateData, transportBlocked, withEventId };

//# sourceMappingURL=_capture.mjs.map