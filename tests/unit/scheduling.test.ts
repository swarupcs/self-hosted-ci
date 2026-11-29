import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import {
  selectCandidates,
  connectionState,
  policySchema,
  schedulerSettingsSchema,
  type CandidateServer,
} from "../../packages/shared/src/index.js";

const a = randomUUID(),
  b = randomUUID(),
  c = randomUUID();
const server = (
  id: string,
  extra: Partial<CandidateServer> = {},
): CandidateServer => ({
  id,
  name: id.slice(0, 4),
  state: "standby",
  priority: 100,
  healthy: true,
  architecture: "amd64",
  load: 0,
  ...extra,
});
const settings = (extra: Record<string, unknown> = {}) =>
  schedulerSettingsSchema.parse({
    paused: false,
    mode: "single",
    activeServerId: a,
    maximum: 3,
    ...extra,
  });
const policy = (extra: Record<string, unknown> = {}) =>
  policySchema.parse({
    trusted: true,
    enabled: true,
    branches: ["main"],
    events: ["push"],
    ...extra,
  });
const ids = (r: { servers: CandidateServer[] }) => r.servers.map((s) => s.id);

describe("scheduling candidate selection", () => {
  const fleet = [
    server(a, { state: "active" }),
    server(b, { architecture: "arm64", priority: 10 }),
    server(c, { priority: 50, load: 0.5 }),
  ];
  it("uses configured ranking only inside the eligible repository placement", () => {
    const workers = [
      server(a, { priority: 1, load: 0.9, headroom: 0.1 }),
      server(b, { priority: 20, load: 0.2, headroom: 0.4 }),
      server(c, { priority: 30, load: 0.5, headroom: 0.7 }),
    ];
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic", placementStrategy: "least-loaded" }),
          policy(),
          workers,
        ),
      ),
    ).toEqual([b, c, a]);
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic", placementStrategy: "headroom" }),
          policy(),
          workers,
        ),
      ),
    ).toEqual([c, b, a]);
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic", placementStrategy: "headroom" }),
          policy({ assignment: "pool", serverIds: [a, b] }),
          workers,
        ),
      ),
    ).toEqual([b, a]);
    expect(
      ids(
        selectCandidates(
          settings({ placementStrategy: "headroom" }),
          policy(),
          workers,
        ),
      ),
    ).toEqual([a]);
  });
  it("uses only the active server in single-active mode", () => {
    expect(ids(selectCandidates(settings(), policy(), fleet))).toEqual([a]);
  });
  it("never lets repository assignment override strict single-active mode", () => {
    const r = selectCandidates(
      settings(),
      policy({ assignment: "dedicated", serverId: b }),
      fleet,
    );
    expect(r.servers).toHaveLength(0);
    expect(r.reason).toMatch(/single-active/);
    expect(
      selectCandidates(
        settings(),
        policy({ assignment: "pool", serverIds: [b, c] }),
        fleet,
      ).reason,
    ).toMatch(/pool/);
  });
  it("treats a legacy serverId pin as dedicated", () => {
    expect(
      selectCandidates(settings(), policy({ serverId: b }), fleet).servers,
    ).toHaveLength(0);
  });
  it("leaves work queued when the active server is unhealthy unless failover is enabled", () => {
    const sick = [
      server(a, { state: "active", healthy: false }),
      ...fleet.slice(1),
    ];
    const r = selectCandidates(settings(), policy(), sick);
    expect(r.servers).toHaveLength(0);
    expect(r.reason).toMatch(/offline|unhealthy/);
    expect(
      ids(
        selectCandidates(
          settings({ failover: { enabled: true, fallbackServerId: c } }),
          policy(),
          sick,
        ),
      ),
    ).toEqual([c]);
  });
  it("orders automatic candidates by priority then load and respects architecture", () => {
    expect(
      ids(selectCandidates(settings({ mode: "automatic" }), policy(), fleet)),
    ).toEqual([b, c, a]);
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic" }),
          policy({ architectures: ["amd64"] }),
          fleet,
        ),
      ),
    ).toEqual([c, a]);
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic" }),
          policy({ assignment: "preferred", serverId: a }),
          fleet,
        ),
      )[0],
    ).toBe(a);
    expect(
      ids(
        selectCandidates(
          settings({ mode: "automatic" }),
          policy({ assignment: "dedicated", serverId: c }),
          fleet,
        ),
      ),
    ).toEqual([c]);
  });
  it("applies repository assignments in repository mode with optional fallback", () => {
    const s = settings({ mode: "repository" });
    expect(ids(selectCandidates(s, policy(), fleet))).toEqual([a]);
    expect(
      ids(
        selectCandidates(
          s,
          policy({ assignment: "preferred", serverId: c }),
          fleet,
        ),
      ),
    ).toEqual([c, a]);
    expect(
      ids(
        selectCandidates(
          s,
          policy({ assignment: "pool", serverIds: [a, c] }),
          fleet,
        ),
      ),
    ).toEqual([c, a]);
    expect(
      ids(
        selectCandidates(
          s,
          policy({ assignment: "architecture", architectures: ["arm64"] }),
          fleet,
        ),
      ),
    ).toEqual([b]);
    const down = fleet.map((x) => (x.id === c ? { ...x, healthy: false } : x));
    expect(
      ids(
        selectCandidates(
          s,
          policy({ assignment: "dedicated", serverId: c, fallbackServerId: a }),
          down,
        ),
      ),
    ).toEqual([a]);
    expect(
      selectCandidates(
        s,
        policy({ assignment: "dedicated", serverId: c }),
        down,
      ).reason,
    ).toMatch(/Dedicated/);
  });
  it("excludes paused, draining and maintenance servers", () => {
    const states = ["paused", "draining", "maintenance"].map((state, i) =>
      server([a, b, c][i]!, { state }),
    );
    expect(
      selectCandidates(settings({ mode: "automatic" }), policy(), states)
        .servers,
    ).toHaveLength(0);
  });
  it("validates assignment requirements in repository policies", () => {
    expect(
      policySchema.safeParse({
        ...policy(),
        assignment: "dedicated",
        serverId: null,
      }).success,
    ).toBe(false);
    expect(
      policySchema.safeParse({ ...policy(), assignment: "pool", serverIds: [] })
        .success,
    ).toBe(false);
    // Legacy stored policies without new fields still parse.
    expect(
      policySchema.parse({
        trusted: false,
        enabled: false,
        branches: ["main"],
        events: ["push"],
        serverId: null,
        architectures: ["amd64"],
        maximum: 1,
      }).assignment,
    ).toBe("global");
  });
});
describe("connection state", () => {
  const now = Date.now();
  it("derives pending, enrolling, offline, unhealthy and online", () => {
    expect(connectionState({ state: "standby" }, 90, now)).toBe("pending");
    expect(
      connectionState(
        { state: "standby", credential_expires_at: new Date(now + 1e6) },
        90,
        now,
      ),
    ).toBe("enrolling");
    expect(
      connectionState(
        {
          state: "active",
          credential_expires_at: new Date(now + 1e6),
          heartbeat_at: new Date(now - 120000),
          capabilities: { verified: true },
        },
        90,
        now,
      ),
    ).toBe("offline");
    expect(
      connectionState(
        {
          state: "active",
          credential_expires_at: new Date(now + 1e6),
          heartbeat_at: new Date(now - 1000),
          capabilities: { verified: false },
        },
        90,
        now,
      ),
    ).toBe("unhealthy");
    expect(
      connectionState(
        {
          state: "active",
          credential_expires_at: new Date(now + 1e6),
          heartbeat_at: new Date(now - 1000),
          capabilities: { verified: true },
        },
        90,
        now,
      ),
    ).toBe("online");
    expect(connectionState({ state: "revoked" }, 90, now)).toBe("revoked");
  });
});
