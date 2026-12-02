import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { outputMasks } from "../../.github/actions/publish-ci-observations/masks.mjs";

it("redacts overlapping literal values without changing neighboring text", () => {
  const mask = outputMasks("alpha-beta", "beta-gamma", "path.(key)");
  expect(mask.redact("alpha-beta-gamma path.(key) pretty")).toBe(
    "[redacted] [redacted] pretty",
  );
});

it("removes mask directives and masks normalized and decoded values", () => {
  const mask = outputMasks();
  expect(mask.line("  \u001b[31m::ADD-MASK::foo%0Abar%25")).toBeUndefined();
  expect(mask.line("\t##[add-mask] old-value ")).toBeUndefined();
  const output = mask.line("[foo]\u0000 bar% old-\u001b[31mvalue remains");
  expect(mask.redact(output)).toBe(
    "[[redacted]] [redacted] [redacted] remains",
  );
});

it("halts optional uploads when a mask cannot be registered safely", () => {
  const truncated = outputMasks();
  truncated.overflowingLine("::add-mask::too-long");
  expect(truncated.redact("previous pending text")).toBe("");
  const malformed = outputMasks();
  malformed.line("::add-mask broken delimiter");
  expect(malformed.enabled).toBe(false);
  const full = outputMasks(
    Array.from({ length: 65 }, (_, i) => `mask-${i}`).join("\n"),
  );
  expect(full.enabled).toBe(false);
  const ordinary = outputMasks("safe");
  ordinary.overflowingLine("ordinary long line");
  expect(ordinary.redact("safe")).toBe("[redacted]");
});

const action = fileURLToPath(
  new URL(
    "../../.github/actions/publish-ci-observations/publish.mjs",
    import.meta.url,
  ),
);
const mock = Buffer.from(
  `globalThis.fetch=async (target, options) => {
  if (new URL(target).hostname === 'issuer.actions.githubusercontent.com') return Response.json({value:'fixture.jwt.value'});
  if (target !== 'https://observations.example.test/api/v1/ci/observations' || options.method !== 'POST') throw new Error('Unexpected request');
  process.stdout.write('Uploaded fixture: '+options.body+'\\n');
  return new Response(null, {status:204});
};`,
).toString("base64");

function runAction(script: string) {
  return spawnSync(
    process.execPath,
    ["--import", "data:text/javascript;base64," + mock, action],
    {
      encoding: "utf8",
      timeout: 8000,
      env: {
        ...process.env,
        OBSERVATION_API: "https://observations.example.test",
        OBSERVATION_SOURCE: "test",
        OBSERVATION_LOG_SCOPE: "job",
        OBSERVATION_JUNIT: "",
        OBSERVATION_SCRIPT: script,
        OBSERVATION_MASK_VALUES: "early-mask\nmask-suffix",
        ACTIONS_ID_TOKEN_REQUEST_URL:
          "https://issuer.actions.githubusercontent.com/identity",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token",
      },
    },
  );
}

it("uses configured and cross-stream masks before posting while retaining the script exit code", () => {
  const result = runAction(
    [
      '[ -z "${OBSERVATION_MASK_VALUES+x}" ] || exit 88',
      "printf '%s\\n' 'early-mask-suffix'",
      "printf '%s\\n' '::ADD-MASK::two-streams'",
      "printf '%s\\n' 'before two-streams after' >&2",
      "printf '%s\\n' 'fixture-request-token'",
      "exit 7",
    ].join("\n"),
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(7);
  const payload = result.stdout
    .split("\n")
    .find((line) => line.startsWith("Uploaded fixture: "));
  expect(payload).toBeDefined();
  expect(JSON.parse(payload!.slice("Uploaded fixture: ".length))).toMatchObject(
    {
      scope: "job",
      kind: "log",
      text: "[redacted]\nbefore [redacted] after\n[redacted]\n",
    },
  );
});

it("discards the pending batch on a truncated mask without failing the command", () => {
  const result = runAction(
    "printf 'before\\n::add-mask::%07990d\\nafter\\n' 0",
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("after");
  expect(result.stdout).not.toContain("Uploaded fixture:");
  expect(result.stderr).toContain("Streamed output was disabled");
});
