import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";

const env = process.env;
const api = new URL(env.OBSERVATION_API);
if (
  api.protocol !== "https:" ||
  api.username ||
  api.password ||
  api.pathname !== "/" ||
  api.search ||
  api.hash
)
  throw new Error("Specify the HTTPS API origin");
const endpoint = api.origin + "/api/v1/ci/observations";
const source = env.OBSERVATION_SOURCE || env.GITHUB_JOB;
if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(source ?? ""))
  throw new Error("Invalid observation source name");
const logScope = env.OBSERVATION_LOG_SCOPE || "run";
if (logScope !== "job" && logScope !== "run")
  throw new Error("Use run or job for the observation log scope");
const prefix = randomUUID();
let token,
  tokenAt = 0,
  reported = false,
  seq = 0;
let limited = false;
async function identity() {
  if (token && Date.now() - tokenAt < 180000) return token;
  const issuer = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (
    issuer.protocol !== "https:" ||
    !issuer.hostname.endsWith(".actions.githubusercontent.com") ||
    issuer.username ||
    issuer.password ||
    issuer.port
  )
    throw new Error("Invalid Actions identity endpoint");
  issuer.searchParams.set("audience", endpoint);
  const response = await fetch(issuer, {
    headers: { Authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    redirect: "error",
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error("GitHub identity unavailable");
  token = (await response.json()).value;
  if (typeof token !== "string" || !/^[\w.-]{1,12000}$/.test(token))
    throw new Error("Invalid GitHub workflow identity");
  console.log("::add-mask::" + token);
  tokenAt = Date.now();
  return token;
}
async function publish(data) {
  if (limited && data.kind === "log") return;
  const jobScoped = data.kind === "log" && logScope === "job";
  const body = JSON.stringify({
    ...data,
    ...(jobScoped ? { scope: "job" } : {}),
    source,
    key: `${prefix}-${++seq}`,
  });
  try {
    for (const delay of jobScoped ? [0, 2000, 4000, 8000] : [0]) {
      if (delay) await setTimeout(delay);
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: "Bearer " + (await identity()),
          "Content-Type": "application/json",
        },
        body,
      });
      if (response.ok) return;
      if (response.status === 429 && data.kind === "log") limited = true;
      if (!jobScoped || response.status !== 409) break;
    }
    throw new Error("ineligible or unavailable");
  } catch {
    if (!reported)
      console.warn(
        "::warning::CI observations could not be uploaded. Check OIDC permissions and the API repository allowlist.",
      );
    reported = true;
  }
}
let pending = "",
  sending = null,
  total = 0,
  capture = true;
const masks = new Set([env.ACTIONS_ID_TOKEN_REQUEST_TOKEN].filter(Boolean));
function addLine(line) {
  if (line.startsWith("::add-mask::")) {
    const mask = line
      .slice("::add-mask::".length)
      .replaceAll("%0A", "\n")
      .replaceAll("%0D", "\r")
      .replaceAll("%25", "%");
    for (const value of mask.split(/\r\n|\r|\n/).filter(Boolean)) {
      if (!masks.has(value) && masks.size >= 64) capture = false;
      if (capture) masks.add(value);
    }
    return;
  }
  if (!capture) return;
  for (const mask of masks) line = line.replaceAll(mask, "[redacted]");
  addOutput(line + "\n");
}
function lineReader() {
  let partial = "",
    overflow = false;
  const decoder = new StringDecoder("utf8");
  const push = (text) => {
    const parts = text.split("\n");
    for (const [index, part] of parts.entries()) {
      if (!overflow) {
        if (partial.length + part.length > 7900) {
          overflow = true;
          partial = "";
        } else partial += part;
      }
      if (index < parts.length - 1) {
        if (!overflow) addLine(partial.replace(/\r$/, ""));
        partial = "";
        overflow = false;
      }
    }
  };
  return {
    write: (data) => push(decoder.write(data)),
    end: () => {
      push(decoder.end());
      if (!overflow && partial) addLine(partial);
    },
  };
}
const limit = 256_000;
function addOutput(data) {
  if (data.length > Math.min(limit - total, 8000 - pending.length)) return;
  pending += data;
  total += data.length;
}
function flush() {
  if (sending || !pending) return;
  const text = pending;
  pending = "";
  sending = publish({ kind: "log", text }).finally(() => {
    sending = null;
  });
}
let status = 0;
if (env.OBSERVATION_SCRIPT) {
  const child = spawn(
    "bash",
    ["-eo", "pipefail", "-c", env.OBSERVATION_SCRIPT],
    { stdio: ["inherit", "pipe", "pipe"] },
  );
  for (const [stream, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    const reader = lineReader();
    stream.on("data", (data) => {
      target.write(data);
      reader.write(data);
    });
    stream.on("end", reader.end);
  }
  const timer = setInterval(flush, 2000);
  try {
    status = await new Promise((done) => {
      child.once("error", () => done(1));
      child.once("close", (code) => done(code ?? 1));
    });
  } finally {
    clearInterval(timer);
    await sending;
    flush();
    await sending;
  }
}
if (env.OBSERVATION_JUNIT) {
  try {
    const root = await realpath(env.GITHUB_WORKSPACE);
    const path = await realpath(resolve(root, env.OBSERVATION_JUNIT));
    const entry = relative(root, path);
    if (isAbsolute(entry) || entry === ".." || entry.startsWith("../"))
      throw new Error("JUnit path escaped the workspace");
    const file = await open(path, "r");
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 350000)
        throw new Error("JUnit input exceeds bounds");
      const buffer = Buffer.alloc(350001);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 350000) throw new Error("JUnit input exceeds bounds");
      await publish({
        kind: "junit",
        xml: buffer.subarray(0, bytesRead).toString("utf8"),
      });
    } finally {
      await file.close();
    }
  } catch {
    console.warn("::warning::JUnit report unavailable or larger than 350 KB.");
  }
}
process.exitCode = status;
