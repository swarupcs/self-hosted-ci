import { describe, expect, it } from "vitest";
import { policySchema } from "../../packages/shared/src/index.js";
import {
  defaultRepositorySettings,
  effectiveRepositoryPolicy,
  materializePolicy,
} from "../../apps/api/src/repository-policy.js";

const policy = policySchema.parse({
  trusted: true,
  enabled: true,
  branches: ["main"],
  events: ["push"],
});
const fixture = (visibility: string) => ({
  id: 1,
  eligible: visibility === "private",
  policy,
  metadata: { visibility, installed: true, identityReasons: [] },
});

describe("repository eligibility and routing", () => {
  it.each([
    ["private-only", true, false],
    ["public-only", false, true],
    ["private-and-public", true, true],
    ["selected-repositories", false, false],
  ] as const)(
    "applies %s independently of the hard public boundary",
    (visibilityPolicy, privateEligible, publicEligible) => {
      const settings = { ...defaultRepositorySettings, visibilityPolicy };
      expect(
        effectiveRepositoryPolicy(fixture("private"), settings).eligible,
      ).toBe(privateEligible);
      expect(
        effectiveRepositoryPolicy(fixture("public"), settings),
      ).toMatchObject({
        visibilityEligible: publicEligible,
        eligible: false,
        trusted: false,
        desiredRunner: "github-hosted",
        admissionEligible: false,
      });
    },
  );

  it("applies explicit denial with overrides disabled and only honors allow when permitted", () => {
    const repo = fixture("private");
    const selected = {
      ...defaultRepositorySettings,
      visibilityPolicy: "selected-repositories" as const,
    };
    const allow = {
      ...repo,
      policy: { ...policy, eligibilityOverride: "allow" },
    };
    expect(effectiveRepositoryPolicy(allow, selected).admissionEligible).toBe(
      true,
    );
    expect(
      effectiveRepositoryPolicy(allow, {
        ...selected,
        allowRepositoryOverrides: false,
      }).eligible,
    ).toBe(false);
    expect(
      effectiveRepositoryPolicy(
        {
          ...repo,
          policy: { ...policy, eligibilityOverride: "deny" },
        },
        { ...defaultRepositorySettings, allowRepositoryOverrides: false },
      ).admissionEligible,
    ).toBe(false);
  });

  it("honors workflow and repository preferences independently of trust and eligibility", () => {
    const repo = {
      ...fixture("private"),
      policy: {
        ...policy,
        runnerRouting: "github-hosted",
        workflowRouting: { 5: "self-hosted" },
      },
    };
    expect(effectiveRepositoryPolicy(repo)).toMatchObject({
      desiredRunner: "github-hosted",
      decisionSource: "repository",
    });
    expect(effectiveRepositoryPolicy(repo, undefined, 5)).toMatchObject({
      desiredRunner: "self-hosted",
      decisionSource: "workflow",
    });
    expect(
      effectiveRepositoryPolicy(
        {
          ...repo,
          metadata: { ...repo.metadata, installed: false },
        },
        undefined,
        5,
      ),
    ).toMatchObject({
      desiredRunner: "self-hosted",
      effectiveRunner: "blocked",
    });
  });

  it("blocks public JIT after an explicit override, global opt-in and recorded approval", () => {
    const repo = {
      ...fixture("public"),
      policy: {
        ...policy,
        eligibilityOverride: "allow",
        runnerRouting: "self-hosted",
        publicTrust: {
          workflows: [5],
          branches: ["main"],
          approvedBy: "admin",
          approvedAt: "2026-11-29T00:00:00Z",
        },
      },
    };
    expect(
      effectiveRepositoryPolicy(repo, {
        ...defaultRepositorySettings,
        allowPublicSelfHostedExecution: true,
      }),
    ).toMatchObject({
      eligible: true,
      trusted: true,
      desiredRunner: "self-hosted",
      effectiveRunner: "blocked",
      admissionEligible: false,
      publicExecutionSupported: false,
      reasons: [expect.stringMatching(/cannot be bound/)],
    });
  });

  it("retains legacy private identity across a policy rollback and rejects internal or unknown repositories", () => {
    const repo = { ...fixture("private"), metadata: {} };
    const excluded = materializePolicy(repo, {
      ...defaultRepositorySettings,
      visibilityPolicy: "public-only",
    });
    expect(excluded.eligible).toBe(false);
    expect(
      materializePolicy({ ...repo, ...excluded }, defaultRepositorySettings)
        .eligible,
    ).toBe(true);
    for (const visibility of ["internal", "unknown"]) {
      expect(
        effectiveRepositoryPolicy(fixture(visibility), {
          ...defaultRepositorySettings,
          visibilityPolicy: "private-and-public",
          allowPublicSelfHostedExecution: true,
        }).admissionEligible,
      ).toBe(false);
    }
  });
});
