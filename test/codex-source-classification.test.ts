import { afterEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { readCodexThreadIndex, lookupCodexSourceIndex, projectCodexClassificationInput } from "../src/functions/codex-source-index.js";
import { registerCodexSourceBacklog, startCodexSourceScheduler } from "../src/functions/codex-source-backlog.js";
import { attachCodexCaptureBatch, readCodexSourceStatus } from "../src/functions/codex-source-status.js";
const secret = "SYNTHETIC_PRIVATE_TOKEN C:\\private\\source --private-command <private-body>";
const ownedRoots: Array<{
    root: string;
    parent: string;
}> = [];
afterEach(async () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const { root, parent } of ownedRoots.splice(0)) {
        const actual = await realpath(root), stat = await lstat(actual);
        if (actual !== root || dirname(actual) !== parent || !stat.isDirectory() || stat.isSymbolicLink())
            throw Error("Synthetic classification cleanup target changed");
        await rm(actual, { recursive: true });
        await expect(lstat(actual)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await lstat(parent)).isDirectory()).toBe(true);
    }
});
async function fixture(rows: Array<{
    source: string;
    thread_source: string | null | Uint8Array;
}>) {
    const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "classification-"));
    ownedRoots.push({ root, parent });
    const path = join(root, "state_5.sqlite");
    const db = new DatabaseSync(path);
    try {
        db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,source TEXT,thread_source TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,archived INTEGER)");
        const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)");
        rows.forEach((row, i) => insert.run("s" + i, join(root, "sessions", "rollout-PRIVATE_SYNTHETIC_PATH-" + i + ".jsonl"), root, row.source, row.thread_source, 1000, 2000, 0));
    }
    finally {
        db.close();
    }
    return { root, path };
}
const drain = (discovery: unknown) => ({ unknown: 0, captureUnknown: 0, requiresReconciliation: 0, graphFailures: 0, failures: [], captureCycleComplete: true, discovery });
async function throughScheduler(discovery: unknown) {
    vi.useFakeTimers();
    const sdk = { trigger: vi.fn().mockResolvedValue(drain(discovery)) }, scheduler = startCodexSourceScheduler(sdk as never);
    try {
        await vi.advanceTimersByTimeAsync(0);
        return scheduler.status({ limit: 100 });
    }
    finally {
        await scheduler.stop();
        vi.useRealTimers();
    }
}
describe("closed native classification diagnostics", () => {
    it("carries actual exec and memory labels through discovery, scheduler and official status without accepting capture", async () => {
        const f = await fixture([{ source: "exec", thread_source: secret }, { source: "cli", thread_source: "memory_consolidation" }, { source: secret, thread_source: secret }, { source: "vscode", thread_source: secret }]);
        vi.stubEnv("AGENTMEMORY_CODEX_SOURCE_ROOT", f.root);
        vi.stubEnv("AGENTMEMORY_WORKSPACE_ROOT", f.root);
        vi.stubEnv("AGENTMEMORY_PROJECT_REGISTRY", join(f.root, "unused-registry.json"));
        const before = await readFile(f.path), kv = mockKV(), sdk = mockSdk(), state = structuredClone(kv.store), set = vi.spyOn(kv, "set");
        registerCodexSourceBacklog(sdk as never, kv as never, () => "mine");
        const discovery = await sdk.trigger("mem::codex-source-discover", {}) as {
            unknown: number;
            failures: unknown[];
        };
        expect(discovery).toMatchObject({ unknown: 4, created: 0, initialized: 0, excluded: 0, reconcileRequired: 0, cycleComplete: true });
        const fingerprint = (id: string, source: string, subtype: string) => createHash("sha256")
            .update(JSON.stringify(["codex-index-thread-source-v1", id, source, ["string", subtype]])).digest("hex");
        const expected = [{ source: "exec", threadSource: "not_evaluated" },
            { source: "cli", threadSource: "memory_consolidation", threadSourceTextSha256: fingerprint("s1", "cli", "memory_consolidation") },
            { source: "other", threadSource: "not_evaluated" },
            { source: "vscode", threadSource: "other", threadSourceTextSha256: fingerprint("s3", "vscode", secret) }];
        expect(discovery.failures.map((r: any) => r.classificationInput)).toEqual(expected);
        const scheduler = await throughScheduler(discovery), report = attachCodexCaptureBatch(await readCodexSourceStatus(kv as never, "mine"), scheduler);
        expect(report.pipeline).toMatchObject({ discoveryIssues: 4, discoveryIssueCount: 4, discoveryTargetCount: 4, discoveryDetailsComplete: true });
        expect(report.pipeline!.discoveryRecords.map(r => r.classificationInput)).toEqual(expected);
        expect(report.pipeline!.discoveryRecords.map(r => r.reason)).toEqual(["unsupported_source", "unsupported_thread_source", "unsupported_source", "unsupported_thread_source"]);
        for (const output of [discovery, scheduler, report])
            expect(JSON.stringify(output)).not.toMatch(/SYNTHETIC_PRIVATE_TOKEN|private-command|private-body|private\\\\source/);
        expect(set).not.toHaveBeenCalled();
        expect(kv.store).toEqual(state);
        expect(await readFile(f.path)).toEqual(before);
    });
    it("does not attach diagnostics to supported or already excluded rows", async () => {
        const f = await fixture([{ source: "cli", thread_source: "user" }, { source: "vscode", thread_source: "agent_created_thread" }, { source: "vscode", thread_source: "subagent" }, { source: "cli", thread_source: "guardian_review" }]);
        const page = await readCodexThreadIndex(f.root, { metadataOnly: true });
        expect(page.entries.map(r => r.status)).toEqual(["candidate", "candidate", "excluded", "excluded"]);
        expect(page.entries.every(r => !("classificationInput" in r))).toBe(true);
    });
    it("fingerprints the complete evaluated SQLite text and keeps unmeasured subtypes unknown", async () => {
        const longest = "한".repeat(1365) + "x";
        const read = async (value: string | Uint8Array | null) => {
            const f = await fixture([{ source: "vscode", thread_source: value }]);
            const { entries: [row] } = await readCodexThreadIndex(f.root, { metadataOnly: true });
            if (value === null) {
                expect(row).toMatchObject({ status: "candidate", threadSource: null });
                return;
            }
            expect(row).toMatchObject({ status: "unknown", reason: "unsupported_thread_source" });
            return row?.status === "unknown" ? row.classificationInput?.threadSourceTextSha256 : undefined;
        };
        const original = await read(longest);
        expect(original).toMatch(/^[0-9a-f]{64}$/);
        expect(await read(longest)).toBe(original);
        const other = await read(longest.slice(0, -1) + "y");
        expect(other).toMatch(/^[0-9a-f]{64}$/);
        expect(other).not.toBe(original);
        expect(await read(longest + "y")).toBeUndefined();
        expect(await read("null")).toMatch(/^[0-9a-f]{64}$/);
        expect(await read(null)).toBeUndefined();
        expect(await read(Buffer.from("null"))).toBeUndefined();
    });
    it.each([
        ["unsupported_source", { source: secret, threadSource: "not_evaluated" }],
        ["unsupported_thread_source", { source: "cli", threadSource: secret }],
        ["unsupported_thread_source", { source: "exec", threadSource: "memory_consolidation" }],
        ["native_source_missing", { source: "exec", threadSource: "not_evaluated" }],
        ["unsupported_source", { source: "exec", threadSource: "not_evaluated", raw: secret }],
        ["unsupported_source", { source: "exec", threadSource: "not_evaluated", threadSourceTextSha256: "a".repeat(64) }],
        ["unsupported_thread_source", { source: "vscode", threadSource: "other", threadSourceTextSha256: secret }],
    ])("drops injected diagnostic fields without hiding %s", async (reason, value) => {
        expect(projectCodexClassificationInput(value, reason)).toBeUndefined();
        const scheduler = await throughScheduler({ unknown: 1, reconcileRequired: 0, cycleComplete: true, failures: [{ sessionId: "safe", error: reason, classificationInput: value, raw: secret }] });
        expect(scheduler.pipeline.discoveryIssues).toBe(1);
        expect(scheduler.pipeline.discoveryRecords[0]).toMatchObject({ reason });
        expect(scheduler.pipeline.discoveryRecords[0]).not.toHaveProperty("classificationInput");
        expect(JSON.stringify(scheduler)).not.toContain(secret);
        const report = attachCodexCaptureBatch(await readCodexSourceStatus(mockKV() as never, "mine"), { pipeline: { ...scheduler.pipeline, discoveryRecords: [{ ...scheduler.pipeline.discoveryRecords[0], classificationInput: value }] } });
        expect(report.pipeline!.discoveryRecords[0]).not.toHaveProperty("classificationInput");
        expect(JSON.stringify(report)).not.toContain(secret);
    });
    it("keeps exact-session project and agent checks before reading any classification input", async () => {
        const kv = mockKV(), readIndex = vi.fn();
        await kv.set(KV.sessions, "s", { id: "s", project: "p", agentId: "mine", cwd: process.cwd(), captureExcluded: false });
        const before = structuredClone(kv.store);
        for (const [project, agentId] of [["other", "mine"], ["p", "foreign"], ["*", "mine"]]) {
            await expect(lookupCodexSourceIndex(kv as never, { project, sessionId: "s" }, { sourceRoot: process.cwd(), agentId }, undefined, readIndex)).rejects.toThrow();
        }
        expect(readIndex).not.toHaveBeenCalled();
        expect(kv.store).toEqual(before);
    });
    it("projects a changing descriptor once and returns only its validated fixed values", async () => {
        let sourceReads = 0;
        const descriptor = { get source() { return ++sourceReads === 1 ? "exec" : secret; }, threadSource: "not_evaluated" };
        expect(projectCodexClassificationInput(descriptor, "unsupported_source")).toEqual({ source: "exec", threadSource: "not_evaluated" });
        expect(sourceReads).toBe(1);
        const scheduler = await throughScheduler({ unknown: 1, reconcileRequired: 0, cycleComplete: true, failures: [{ sessionId: "safe", error: "unsupported_source" }] });
        let descriptorReads = 0;
        const row = { sessionId: "safe", category: "discovery_unknown", reason: "unsupported_source", observedAt: new Date().toISOString(),
            get classificationInput() { descriptorReads++; return descriptorReads === 1 ? { source: "exec", threadSource: "not_evaluated" } : { source: secret, threadSource: secret }; } };
        const report = attachCodexCaptureBatch(await readCodexSourceStatus(mockKV() as never, "mine"), { pipeline: { ...scheduler.pipeline, discoveryRecords: [row] } });
        expect(descriptorReads).toBe(1);
        expect(report.pipeline!.discoveryRecords[0]!.classificationInput).toEqual({ source: "exec", threadSource: "not_evaluated" });
        expect(JSON.stringify(report)).not.toContain(secret);
    });
});
