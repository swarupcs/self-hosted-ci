import { constants } from "node:fs";
import {
  lstat,
  chmod,
  open,
  readFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { dirname, join } from "node:path";
import { z } from "zod";
import { architecture } from "../dist/hardware/hardware.service.js";
import { verifyRelease, workerBuild } from "../dist/security/releases.js";

const install = "/opt/self-hosted-ci";
const state = "/opt/.self-hosted-ci-upgrade";
const config = "/etc/self-hosted-ci";
const journal = join(state, "transaction.json");
const previous = join(state, "previous");
const retained = join(state, "retained");
const attempt = join(state, "last-attempt.json");
const marker = join(config, "worker-release.json");
const agentDirectory = "/var/lib/self-hosted-ci-agent";
const agent = "self-hosted-ci-agent.service";
const runtime = "self-hosted-ci-runtime.service";
const network = "self-hosted-ci-network.service";
const checker = "self-hosted-ci-network-check.service";
const recovery = "self-hosted-ci-network-recover.service";
const timer = "self-hosted-ci-network-check.timer";
const units = [agent, runtime, network, checker, recovery, timer];

function run(file, ...args) {
  const result = spawnSync(file, args, { timeout: 360_000, stdio: "inherit" });
  if (result.status !== 0)
    throw new Error(
      "Upgrade preflight or service operation failed: " + args[0],
    );
}
const systemctl = (...args) => run("/usr/bin/systemctl", ...args);
const active = (unit) =>
  spawnSync("/usr/bin/systemctl", ["is-active", "--quiet", unit]).status === 0;
const exists = (path) =>
  lstat(path).then(
    () => true,
    (e) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );

async function inodeAt(path) {
  return (await lstat(path, { bigint: true })).ino.toString();
}

async function boundedFile(path, maximum, rootOwned = false) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > maximum ||
      (rootOwned && (stat.uid !== 0 || stat.mode & 0o022))
    )
      throw new Error("Unsafe upgrade input");
    const buffer = Buffer.alloc(maximum + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maximum) throw new Error("Oversized upgrade input");
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function syncDirectory(directory) {
  const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
async function save(path, data, mode = 0o600) {
  const pending = path + ".new";
  await writeFile(pending, JSON.stringify(data), { mode, flush: true });
  await chmod(pending, mode);
  await rename(pending, path);
  await syncDirectory(dirname(path));
}

async function exchange() {
  // Linux renameat2 keeps the fixed installation path available across reboots.
  run(
    "/usr/bin/python3",
    "-c",
    `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    raise OSError(ctypes.get_errno(), "renameat2 failed")
`,
    install,
    previous,
  );
  await syncDirectory(dirname(install));
  await syncDirectory(state);
}
function stopServices() {
  systemctl("stop", agent, timer, checker, recovery, runtime, network);
}
async function configure(from) {
  for (const unit of units)
    run(
      "/usr/bin/install",
      "-m",
      "0644",
      join(from, "systemd", unit),
      "/etc/systemd/system/",
    );
  systemctl("daemon-reload");
}
function startServices(timerActive) {
  systemctl("start", network, runtime);
  run("/bin/bash", join(install, "scripts/check-network.sh"), "--verify-only");
  systemctl("start", agent);
  if (timerActive) systemctl("start", timer);
}
async function authorise(commandId, id, action = "authorize") {
  const origin = new URL(
    (await boundedFile(join(config, "upgrade-api-origin"), 1024, true))
      .toString()
      .trim(),
  );
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/")
    throw new Error("Invalid pinned control-plane origin");
  const identity = z
    .object({ credential: z.string().regex(/^[A-Za-z0-9_-]{40,160}$/) })
    .parse(
      JSON.parse(
        await boundedFile(join(agentDirectory, "identity.json"), 8192),
      ),
    );
  const response = await fetch(
    new URL(
      "/api/v1/agent/upgrades/" +
        (commandId ? commandId + "/" : "") +
        id +
        "/" +
        action,
      origin,
    ),
    {
      headers: { Authorization: "Bearer " + identity.credential },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    },
  );
  if (response.status !== 204)
    throw new Error("Control plane withheld upgrade authorization");
}
async function verifyArchive(source, destination, document) {
  const file = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== document.artifactBytes)
      throw new Error("Artifact size rejected");
    const digest = createHash("sha256");
    let count = 0;
    const target = await open(destination, "wx", 0o600);
    try {
      await pipeline(
        file.createReadStream({ autoClose: false }),
        new Transform({
          transform(chunk, _, done) {
            count += chunk.length;
            if (count > document.artifactBytes) {
              done(new Error("Artifact size rejected"));
              return;
            }
            digest.update(chunk);
            done(null, chunk);
          },
        }),
        target.createWriteStream({ autoClose: false }),
      );
    } finally {
      await target.close();
    }
    if (
      count !== document.artifactBytes ||
      digest.digest("hex") !== document.sha256
    )
      throw new Error("Artifact checksum rejected");
  } finally {
    await file.close();
  }
}
function idle() {
  run(
    "/bin/bash",
    "-euo",
    "pipefail",
    "-c",
    `
    uid=$(id -u ci-runtime)
    docker_ci() { timeout 15s runuser -u ci-runtime -- docker --host "unix:///run/user/$uid/docker.sock" "$@"; }
    docker_ci info --format '{{json .SecurityOptions}}' | jq -e 'any(.[];contains("rootless"))' >/dev/null
    running=$(docker_ci ps --filter label=io.self-hosted-ci.instance --quiet)
    [[ -z "$running" ]]
  `,
  );
}
async function rollback() {
  const pending = JSON.parse(await readFile(journal, "utf8"));
  if (pending.completed) {
    await save(marker, pending.completed, 0o644);
    await rm(retained, { recursive: true, force: true });
    await unlink(journal);
    return;
  }
  stopServices();
  if ((await inodeAt(install)) !== pending.installInode) await exchange();
  if (
    (await exists(previous)) &&
    (await inodeAt(previous)) === pending.candidateInode
  )
    await rm(previous, { recursive: true, force: true });
  if (await exists(retained)) await rename(retained, previous);
  await configure(install);
  if (pending.installed) await save(marker, pending.installed, 0o644);
  else await rm(marker, { force: true });
  await unlink(journal);
  if (pending.installed) await authorise(null, pending.installed.id, "restore");
  startServices(pending.timerActive);
}

async function apply() {
  await mkdir(state, { recursive: true, mode: 0o700 });
  if (await exists(journal)) {
    await rollback();
    return;
  }
  const spool = await open(
    join(agentDirectory, "upgrades"),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  ).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!spool) return;
  const inbox = "/proc/self/fd/" + spool.fd;
  const request = join(inbox, "request.json");
  let stage, artifact;
  try {
    if (!(await exists(request))) return;
    stage = await mkdtemp(join(state, "candidate-"));
    const raw = z
      .strictObject({
        release: z.unknown(),
        commandId: z.uuid(),
        rollbackFrom: z.uuid().optional(),
      })
      .parse(JSON.parse(await boundedFile(request, 16_384)));
    if (
      (await exists(attempt)) &&
      JSON.parse(await readFile(attempt, "utf8")) === raw.commandId
    )
      throw new Error("Upgrade command has already been attempted");
    const trust = await boundedFile(
      join(config, "agent-release.pub"),
      8192,
      true,
    );
    const { document } = verifyRelease(
      raw.release,
      trust.toString(),
      architecture(),
    );
    if (!document.build || !document.artifactBytes)
      throw new Error("A native worker manifest is required");
    const installed = (await exists(marker))
      ? JSON.parse(await readFile(marker, "utf8"))
      : null;
    if (
      raw.rollbackFrom &&
      (installed?.id !== raw.rollbackFrom ||
        installed.pending === true ||
        installed.sequence <= document.sequence)
    )
      throw new Error("Rollback source release has changed");
    if (
      !raw.rollbackFrom &&
      installed &&
      document.sequence <= installed.sequence
    )
      throw new Error(
        "Release sequence has already been installed or superseded",
      );
    const archive = join(stage, "artifact.tar.gz");
    const candidate = join(stage, "worker");
    artifact = join(inbox, document.id + ".tar.gz");
    await verifyArchive(artifact, archive, document);
    await mkdir(candidate);
    run(
      "/usr/bin/python3",
      join(install, "scripts/extract-worker-release.py"),
      archive,
      candidate,
    );
    for (const script of [
      "apply-agent-upgrade.mjs",
      "extract-worker-release.py",
    ])
      if (!(await exists(join(candidate, "scripts", script))))
        throw new Error("Candidate lacks upgrade recovery support");
    const build = workerBuild.parse(
      JSON.parse(await readFile(join(candidate, "worker-build.json"), "utf8")),
    );
    if (JSON.stringify(build) !== JSON.stringify(document.build))
      throw new Error("Artifact metadata rejected");
    const authorization = raw.rollbackFrom ? "authorize-rollback" : "authorize";
    await authorise(raw.commandId, document.id, authorization);
    idle();
    const timerActive = active(timer);
    // Until health checks commit the exchange, retain the earlier good tree too.
    if (await exists(previous)) {
      if (await exists(retained))
        await rm(previous, { recursive: true, force: true });
      else await rename(previous, retained);
    }
    await rename(candidate, previous);
    const transaction = {
      installed,
      timerActive,
      installInode: await inodeAt(install),
      candidateInode: await inodeAt(previous),
    };
    await save(attempt, raw.commandId);
    await save(journal, transaction);
    stopServices();
    await authorise(raw.commandId, document.id, authorization);
    idle();
    await exchange();
    await configure(install);
    const next = {
      id: document.id,
      version: document.version,
      commit: build.commit,
      sequence: Math.max(document.sequence, installed?.sequence ?? 0),
    };
    await save(marker, { ...next, pending: true }, 0o644);
    startServices(timerActive);
    for (let i = 0; i < 12; i++) {
      try {
        await authorise(raw.commandId, document.id, "running");
        await save(journal, { ...transaction, completed: next });
        await save(marker, next, 0o644);
        await rm(retained, { recursive: true, force: true });
        await unlink(journal);
        console.log("Worker upgrade completed", document.id);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }
    throw new Error("Updated worker was not confirmed by the control plane");
  } catch (error) {
    if (await exists(journal)) await rollback();
    throw error;
  } finally {
    try {
      await rm(request, { force: true });
      if (artifact) await rm(artifact, { force: true });
      if (stage) await rm(stage, { recursive: true, force: true });
    } finally {
      await spool.close();
    }
  }
}
await apply();
