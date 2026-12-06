import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A real, test-owned metadata index for native-reader fixtures. No operating sources. */
export function seedCodexThreadIndex(root: string,
  session: { id: string; cwd: string; startedAt?: string }, sourcePath: string) {
  const path = join(root, "state_5.sqlite");
  if (existsSync(path)) throw Error("Synthetic index already exists");
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,source TEXT,thread_source TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,archived INTEGER)");
    const at = Date.parse(session.startedAt ?? "2026-01-01T00:00:00.000Z");
    db.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)").run(session.id, join(root,sourcePath), session.cwd, "vscode", "user", at, at, 0);
  } finally { db.close(); }
}
