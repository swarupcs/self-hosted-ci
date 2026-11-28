import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Runner } from "../../src/database/client.js";
const runner = (name: string, repoId = 1): Runner => ({
  name,
  repoId,
  profile: "node",
  githubId: null,
  containerId: null,
  status: "reserved",
  cpu: 1.5,
  memoryMb: 2048,
  diskGb: 8,
  created: Date.now(),
  attempt: 1,
});
const limits = { maximum: 3, cpu: 3, memoryMb: 4096, diskGb: 16, perRepo: 1 };
function setup(path = ":memory:") {
  const s = new Store(path);
  s.db
    .prepare(
      "INSERT OR IGNORE INTO repositories(id,name,eligible) VALUES (1,?,1),(2,?,1)",
    )
    .run("app", "other");
  return s;
}
describe("persistent transactional reservations", () => {
  it("starts paused and never stores JIT data", () => {
    const s = setup();
    try {
      expect(s.state("paused")).toBe("true");
      expect(
        s.db
          .prepare("PRAGMA table_info(runners)")
          .all()
          .some((c: any) => c.name.includes("jit")),
      ).toBe(false);
    } finally {
      s.close();
    }
  });
  it("enforces per-repository and global mixed budgets", () => {
    const s = setup();
    try {
      expect(s.reserve(runner("one"), limits)).toBe(true);
      expect(s.reserve(runner("two"), limits)).toBe(false);
      expect(s.reserve(runner("three", 2), limits)).toBe(true);
      expect(s.reserve(runner("four", 2), { ...limits, perRepo: 3 })).toBe(
        false,
      );
      expect(s.active().length).toBe(2);
    } finally {
      s.close();
    }
  });
  it("retains reservations during termination and releases after confirmation", () => {
    const s = setup();
    try {
      s.reserve(runner("one"), limits);
      s.patch("one", { status: "terminating" });
      expect(s.active()).toHaveLength(1);
      s.release("one", "destroyed");
      expect(s.active()).toHaveLength(0);
      expect(s.db.prepare("SELECT * FROM reservations").all()).toHaveLength(0);
    } finally {
      s.close();
    }
  });
  it("serializes reservations across connections and survives reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-test-"));
    const path = join(dir, "state.db");
    const a = setup(path),
      b = setup(path);
    try {
      expect(a.reserve(runner("one"), { ...limits, maximum: 1 })).toBe(true);
      expect(b.reserve(runner("two", 2), { ...limits, maximum: 1 })).toBe(
        false,
      );
      await a.db.backup(join(dir, "backup.db"));
      const backup = new Store(join(dir, "backup.db"));
      try {
        expect(backup.active()[0]?.name).toBe("one");
        expect(backup.db.pragma("integrity_check", { simple: true })).toBe(
          "ok",
        );
      } finally {
        backup.close();
      }
    } finally {
      a.close();
      b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
