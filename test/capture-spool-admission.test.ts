import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSpool, CLIENT_WRITE_AHEAD, spoolPaths, type SpoolPolicy } from "../src/capture/spool.js";

// Set the transition precisely between name enumeration and stat, without a timing race.
const probe = vi.hoisted(() => ({ beforeStat: undefined as ((path: unknown) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      probe.beforeStat?.(args[0]);
      return fs.statSync(...args);
    },
  };
});

const url = "http://127.0.0.1:4811";
const policy: SpoolPolicy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 3600_000, maxRecordBytes: 16 * 1024 };
const eventId = "evc_admission001";
const body = { eventId, project: "synthetic", sessionId: "synthetic-session", data: { marker: "admission" } };
let dir: string;

function enqueue() {
  return appendSpool(url, eventId, body, CLIENT_WRITE_AHEAD, { dir, policy });
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "am-spool-admission-")); });
afterEach(() => { probe.beforeStat = undefined; });

describe("capture write-ahead admission", () => {
  it("waits for a live producer to release its lock before publishing the new event", () => {
    const { lock } = spoolPaths(url, dir);
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    let started: number | undefined;
    probe.beforeStat = path => {
      if (path !== lock) return;
      started ??= performance.now();
      if (performance.now() - started >= 750) unlinkSync(lock);
    };
    const result = enqueue();
    expect(result.spooled).toBe(true);
    expect(JSON.parse(readFileSync(result.claim!, "utf8"))).toMatchObject({ eventId, body });
  });

  it.each(["retained-pending-" + "0".repeat(32) + ".bin", "refused-synthetic.jsonl"])(
    "charges the new name after a %s file moves during the quota check",
    suffix => {
      const { name } = spoolPaths(url, dir);
      const before = join(dir, name + "." + suffix);
      const after = join(dir, name + ".draining-100-1-requeue.jsonl");
      const seed = Buffer.alloc(policy.maxBytes, 0x78);
      writeFileSync(before, seed);
      probe.beforeStat = path => {
        if (path === before) {
          linkSync(before, after);
          unlinkSync(before);
        }
      };
      expect(enqueue()).toEqual({ spooled: false, dropped: "full" });
      expect(existsSync(before)).toBe(false);
      expect(readFileSync(after).equals(seed)).toBe(true);
      expect(readdirSync(dir).filter(file => file.endsWith(".jsonl"))).toEqual([name + ".draining-100-1-requeue.jsonl"]);
    },
  );

  it("preserves the held file and declines admission when every census races a rename", () => {
    const { name } = spoolPaths(url, dir);
    const first = join(dir, name + ".refused-first.jsonl");
    const second = join(dir, name + ".refused-second.jsonl");
    writeFileSync(first, "synthetic");
    let moves = 0;
    probe.beforeStat = path => {
      if (path !== first && path !== second) return;
      // Detect an unbounded retry without hanging the suite.
      if (++moves > 10) throw new Error("unexpected extra retry");
      linkSync(path, path === first ? second : first);
      unlinkSync(path);
    };
    expect(enqueue()).toEqual({ spooled: false, dropped: "error" });
    expect(moves).toBeGreaterThan(1);
    expect(moves).toBeLessThanOrEqual(10);
    const files = readdirSync(dir).filter(file => file.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]!), "utf8")).toBe("synthetic");
  });

  it("fails closed when a held file cannot be measured", () => {
    const { name } = spoolPaths(url, dir);
    const held = join(dir, name + ".draining-unreadable.jsonl");
    writeFileSync(held, "synthetic");
    probe.beforeStat = path => {
      if (path === held) throw Object.assign(new Error("synthetic read failure"), { code: "EACCES" });
    };
    expect(enqueue()).toEqual({ spooled: false, dropped: "error" });
    expect(readFileSync(held, "utf8")).toBe("synthetic");
    expect(readdirSync(dir).filter(file => file.endsWith(".jsonl"))).toEqual([name + ".draining-unreadable.jsonl"]);
  });
});
