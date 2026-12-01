import { runnerResourceSample } from "@self-hosted-ci/shared";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  existsSync,
} from "node:fs";
import { Command } from "commander";
import { z } from "zod";
import pino from "pino";
import { loadConfig } from "@self-hosted-ci/engine/config/config.loader";
import { RuntimeError } from "@self-hosted-ci/engine/runtime/readiness";
import { Broker } from "@self-hosted-ci/engine/runtime/broker.client";
import { managerLock } from "@self-hosted-ci/engine/utils/lock";
import { AgentState } from "./state.js";
import { prepareUpgrade } from "./upgrades.js";
import { Worker } from "./worker.js";
import { hostResourceSampler } from "./host-resources.js";
const log = pino(),
  cli = new Command();
const identitySchema = z.strictObject({
  version: z.literal(1),
  serverId: z.uuid(),
  generation: z.number().int(),
  rotatedAt: z.number().optional(),
  credential: z.string().min(40),
  apiUrl: z.url(),
});
function url(value: string) {
  const u = new URL(value);
  if (
    u.protocol !== "https:" &&
    !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))
  )
    throw new Error("Agent requires HTTPS");
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash)
    throw new Error("Use an API origin without credentials or path");
  return u.origin;
}
class ControlPlaneError extends Error {
  constructor(readonly status: number) {
    super("Control plane rejected the request");
  }
}

async function request(
  base: string,
  path: string,
  body?: unknown,
  credential?: string,
) {
  const response = await fetch(base + "/api/v1/agent" + path, {
    method: body === undefined ? "GET" : "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new ControlPlaneError(response.status);
  return (await response.json()) as any;
}
function save(path: string, value: unknown) {
  writeFileSync(path + "." + process.pid + ".new", JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(path + "." + process.pid + ".new", path);
}
cli.name("self-hosted-ci-agent");
cli
  .command("enroll")
  .requiredOption("--api-url <url>")
  .requiredOption("--token-file <path>")
  .requiredOption("--identity <path>")
  .action(async (options) => {
    const st = lstatSync(options.tokenFile);
    if (
      !st.isFile() ||
      st.isSymbolicLink() ||
      (process.platform === "linux" && (st.mode & 0o077) !== 0)
    )
      throw new Error("Enrollment token file must be private and regular");
    const apiUrl = url(options.apiUrl),
      token = readFileSync(options.tokenFile, "utf8").trim();
    save(options.identity, {
      ...(await request(apiUrl, "/enroll", { token })),
      apiUrl,
      rotatedAt: Date.now(),
    });
    log.info("Worker enrolled on standby");
  });
cli
  .command("start")
  .option(
    "--identity <path>",
    "Identity file",
    "/var/lib/self-hosted-ci-agent/identity.json",
  )
  .option(
    "--database <path>",
    "Local state",
    "/var/lib/self-hosted-ci-agent/state.db",
  )
  .action(async (options) => {
    const st = lstatSync(options.identity);
    if (
      !st.isFile() ||
      (process.platform === "linux" && (st.mode & 0o077) !== 0)
    )
      throw new Error("Identity file must be private");
    const identity = identitySchema.parse(
        JSON.parse(readFileSync(options.identity, "utf8")),
      ),
      base = url(identity.apiUrl),
      config = loadConfig();
    identity.rotatedAt ??= st.mtimeMs;
    const release = managerLock(options.database + ".lock");
    const state = new AgentState(options.database),
      worker = new Worker(
        identity.serverId,
        config,
        state,
        new Broker(config.runtime.socket),
        "/var/lib/self-hosted-ci-agent",
        (raw, commandId, rollbackFrom) =>
          prepareUpgrade(raw, {
            commandId,
            rollbackFrom,
            base,
            credential: identity.credential,
          }),
      );
    let stopping = false;
    process.once("SIGTERM", () => {
      stopping = true;
    });
    process.once("SIGINT", () => {
      stopping = true;
    });
    let failures = 0;
    let enforcing = false;
    const watchdog = setInterval(() => {
      if (enforcing) return;
      enforcing = true;
      void worker
        .enforceDeadlines()
        .catch(() =>
          log.error("Runner deadline cleanup failed; reservation retained"),
        )
        .finally(() => {
          enforcing = false;
        });
    }, 5000);
    let lastReconciliationCode: string | undefined;
    let recoveryProtocol = false;
    let upgradeProtocol = false;
    let rollbackProtocol = false;
    let commandWait = 0;
    let sampling = false;
    let sampledAt = 0;
    let ioProtocol = false;
    const sampleHost = hostResourceSampler(worker.storage);
    let hostInterval = 0;
    let storageProtocol = false;
    let profileProtocol = false;
    let hostSampling = false;
    let hostSampleStartedAt = 0;
    let hostSample: Awaited<ReturnType<typeof sampleHost>>;
    let samples: z.infer<typeof runnerResourceSample>[] | undefined;
    try {
      while (!stopping) {
        const start = Date.now();
        const disk = identitySchema.parse(
          JSON.parse(readFileSync(options.identity, "utf8")),
        );
        if (
          disk.serverId !== identity.serverId ||
          disk.apiUrl !== identity.apiUrl
        )
          throw new Error("Identity changed unexpectedly");
        Object.assign(identity, {
          ...disk,
          rotatedAt: disk.rotatedAt ?? st.mtimeMs,
        });
        let reconciled = false;
        try {
          await worker.reconcile();
          reconciled = true;
          lastReconciliationCode = undefined;
        } catch (error) {
          const code =
            error instanceof RuntimeError
              ? error.code
              : "AGENT_RECONCILIATION_FAILED";
          if (code !== lastReconciliationCode)
            log.warn(
              { component: "agent", operation: "reconcile", code },
              "Local runner reconciliation deferred",
            );
          lastReconciliationCode = code;
        }
        try {
          const {
            runtimeStatus,
            runtimeStorage,
            workerProfiles,
            ...capabilities
          } = await worker.capabilities(reconciled);
          let installedRelease;
          if (upgradeProtocol) {
            try {
              installedRelease = JSON.parse(
                readFileSync("/etc/self-hosted-ci/worker-release.json", "utf8"),
              );
            } catch {
              // An existing installation may have no signed release metadata yet.
            }
          }
          const submittedSamples = samples;
          const ack = await request(
            base,
            "/heartbeat",
            {
              version: 1,
              capabilities: recoveryProtocol
                ? { ...capabilities, runtimeStatus }
                : capabilities,
              hostResources: hostInterval ? hostSample : undefined,
              runtimeStorage: storageProtocol ? runtimeStorage : undefined,
              workerProfiles: profileProtocol ? workerProfiles : undefined,
              events: state.events(),
              runnerResources: ioProtocol
                ? submittedSamples
                : submittedSamples?.map(({ name, memoryMb, cpuPercent }) => ({
                    name,
                    memoryMb,
                    cpuPercent,
                  })),
              runners: state
                .runners()
                .map((r) => ({ name: r.name, running: r.state === "running" })),
              agent: {
                ...worker.agentReport(),
                installedRelease,
                rollbackReady: rollbackProtocol ? true : undefined,
                upgradeReady:
                  upgradeProtocol &&
                  existsSync("/etc/self-hosted-ci/agent-release.pub")
                    ? true
                    : undefined,
              },
            },
            identity.credential,
          );
          ioProtocol = ack.runnerIOResourceSupport === true;
          storageProtocol = ack.runtimeStorageSupported === true;
          profileProtocol = ack.workerProfilesSupported === true;
          hostInterval =
            Number.isInteger(ack.hostResourceIntervalSeconds) &&
            ack.hostResourceIntervalSeconds >= 10 &&
            ack.hostResourceIntervalSeconds <= 60
              ? ack.hostResourceIntervalSeconds * 1000
              : 0;
          if (
            hostInterval &&
            !hostSampling &&
            Date.now() - hostSampleStartedAt >= hostInterval
          ) {
            hostSampleStartedAt = Date.now();
            hostSampling = true;
            void sampleHost()
              .then((sample) => {
                hostSample = sample;
              })
              .catch(() => {
                hostSample = undefined;
              })
              .finally(() => {
                hostSampling = false;
              });
          }
          if (samples === submittedSamples) samples = undefined;
          if (
            ack.runnerResourceSupport === true &&
            !sampling &&
            Date.now() - sampledAt >= 60_000
          ) {
            const names = state
              .runners()
              .filter((runner) => runner.state === "running")
              .slice(0, 32)
              .map(({ name }) => name);
            if (names.length) {
              sampledAt = Date.now();
              sampling = true;
              const legacySample = () =>
                worker.broker.call({ op: "resources", names }, 6000);
              const requestSample = ioProtocol
                ? worker.broker
                    .call({ op: "resources", names, io: true }, 6000)
                    .catch(legacySample)
                : legacySample();
              void requestSample
                .then((data) => {
                  samples = z.array(runnerResourceSample).max(32).parse(data);
                })
                .catch(() => {}) // Mixed agent/broker releases can leave measurements unavailable.
                .finally(() => {
                  sampling = false;
                });
            }
          }
          recoveryProtocol = ack.runtimeRecoverySupported === true;
          upgradeProtocol = ack.workerUpgradeSupported === true;
          rollbackProtocol = ack.workerRollbackSupported === true;
          commandWait = z
            .number()
            .int()
            .min(0)
            .max(10)
            .catch(0)
            .parse(ack.commandWaitSeconds);
          state.ack(z.array(z.uuid()).parse(ack.acknowledged));
          // Rotate every 30 days, or immediately when an administrator requests it.
          if (
            ack.rotate === true ||
            Date.now() - identity.rotatedAt! > 30 * 86400000
          ) {
            const rotated = await request(
              base,
              "/rotate",
              {},
              identity.credential,
            );
            const next = {
              ...identity,
              credential: z.string().min(40).parse(rotated.credential),
              rotatedAt: Date.now(),
            };
            save(options.identity, next);
            Object.assign(identity, next);
          }
          state.db
            .prepare(
              "DELETE FROM commands WHERE created<? AND state!='accepted' AND NOT EXISTS(SELECT 1 FROM runners WHERE command_id=commands.id)",
            )
            .run(Date.now() - 30 * 86400000);

          const commands = await request(
            base,
            commandWait ? `/commands?wait=${commandWait}` : "/commands",
            undefined,
            identity.credential,
          );
          const receivedAt = Date.now();
          const batch = z.array(z.unknown()).max(10).parse(commands);
          for (const command of batch)
            await worker.execute(command, receivedAt);
          failures = 0;
          // Report command outcomes immediately. An empty long poll already
          // paced the heartbeat without a separate idle polling loop.
          if (commandWait && (batch.length || Date.now() - start >= 1000))
            continue;
        } catch (error) {
          if (error instanceof ControlPlaneError && error.status === 400) {
            ioProtocol = false;
            samples = undefined;
            recoveryProtocol = false;
            upgradeProtocol = false;
            rollbackProtocol = false;
          }
          failures++;
          if (failures === 1)
            log.warn(
              {
                component: "agent",
                operation: "heartbeat-or-command",
                code: "CONTROL_PLANE_UNAVAILABLE_OR_REJECTED",
              },
              "Control plane unavailable or command rejected; existing runners remain locally bounded",
            );
        }
        // Local enforcement continues every five seconds even during network backoff.
        const delay =
          Math.min(30000, 5000 * 2 ** Math.min(failures, 3)) +
          Math.random() * 1000;
        while (!stopping && Date.now() - start < delay) {
          await new Promise((r) => setTimeout(r, 1000));
          if (Date.now() - start > 5000)
            await worker.reconcile().catch(() => {});
        }
      }
    } finally {
      clearInterval(watchdog);
      while (enforcing) await new Promise((r) => setTimeout(r, 100));
      state.close();
      release();
    }
  });
cli
  .command("rotate")
  .requiredOption("--identity <path>")
  .action(async (options) => {
    const identity = identitySchema.parse(
      JSON.parse(readFileSync(options.identity, "utf8")),
    );
    const rotated = await request(
      url(identity.apiUrl),
      "/rotate",
      {},
      identity.credential,
    );
    save(options.identity, {
      ...identity,
      credential: rotated.credential,
      rotatedAt: Date.now(),
    });
    log.info("Credential rotated");
  });
await cli.parseAsync();
