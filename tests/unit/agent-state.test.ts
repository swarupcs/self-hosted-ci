import { describe, it, expect } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { AgentState } from "../../apps/agent/src/state.js";
import * as schema from "../../apps/agent/src/schema.js";

describe("agent SQLite state", () => {
  it("keeps the Drizzle model identical to the versioned DDL", () => {
    const state = new AgentState(":memory:");
    try {
      for (const table of [
        schema.commands,
        schema.runners,
        schema.pendingEvents,
        schema.metadata,
      ]) {
        const config = getTableConfig(table);
        const actual = state.db
          .prepare(`PRAGMA table_info(${config.name})`)
          .all() as {
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }[];
        expect(
          actual.map((c) => [c.name, c.type, !!c.notnull || !!c.pk, !!c.pk]),
        ).toEqual(
          config.columns.map((c) => [
            c.name,
            c.getSQLType().toUpperCase(),
            c.notNull,
            c.primary,
          ]),
        );
      }
      expect(state.db.pragma("user_version", { simple: true })).toBe(1);
    } finally {
      state.close();
    }
  });

  it("stores events in order, acknowledges them and keeps metadata", () => {
    const state = new AgentState(":memory:");
    try {
      state.event({
        type: "runner.started",
        name: "personal-ci-1-node-amd64-0123456789ab",
      });
      state.event({
        type: "runner.destroyed",
        name: "personal-ci-1-node-amd64-0123456789ab",
      });
      const events = state.events();
      expect(events.map((e) => e.type)).toEqual([
        "runner.started",
        "runner.destroyed",
      ]);
      state.ack([events[0]!.id]);
      expect(state.events().map((e) => e.type)).toEqual(["runner.destroyed"]);
      state.setMeta("generation", "3");
      state.setMeta("generation", "4");
      expect(state.meta("generation")).toBe("4");
      expect(state.meta("missing")).toBeUndefined();
    } finally {
      state.close();
    }
  });

  it("finishes an accepted command exactly once", () => {
    const state = new AgentState(":memory:");
    const command = "9bba7594-1812-4a98-915f-2e3603ba8c7f";
    try {
      state.db
        .prepare("INSERT INTO commands VALUES(?,?,'accepted',?)")
        .run(command, "f", Date.now());
      state.finish(command, true);
      state.finish(command, false);
      expect(state.events().map((e) => e.type)).toEqual(["command.completed"]);
    } finally {
      state.close();
    }
  });
});
