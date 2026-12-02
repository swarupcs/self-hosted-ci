import { createConnection, createServer } from "node:net";

const denied = new Set([
  "EACCES",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPERM",
  "ETIMEDOUT",
]);

export function probeTcp(host, port, connect = createConnection) {
  return new Promise((resolve) => {
    let socket;
    let finished = false;
    const finish = (status, code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve({ status, code });
    };
    const timer = setTimeout(() => finish("denied", "ETIMEDOUT"), 2000);
    try {
      socket = connect({ host, port });
      socket.once("connect", () => finish("reachable", "CONNECTED"));
      socket.once("error", ({ code }) =>
        finish(denied.has(code) ? "denied" : "inconclusive", code ?? "UNKNOWN"),
      );
      socket.once("close", () => finish("inconclusive", "CLOSED"));
    } catch (error) {
      finish("inconclusive", error.code ?? "UNKNOWN");
    }
  });
}

export async function verifyLocalTcp(probe = probeTcp) {
  const server = createServer((socket) => socket.end());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return (
      (await probe("127.0.0.1", server.address().port)).status === "reachable"
    );
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

export async function probeRuntimeBoundary(listenerPort, probe = probeTcp) {
  if (
    !Number.isInteger(listenerPort) ||
    listenerPort < 1 ||
    listenerPort > 65535
  )
    throw new Error("Invalid host control listener port");
  const targets = [
    { host: "10.0.2.2", port: listenerPort },
    ...[
      "169.254.169.254",
      "10.0.2.2",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.0.1",
      "::1",
      "fd00:ec2::254",
    ].map((host) => ({ host, port: 80 })),
  ];
  return Promise.all(
    targets.map(async ({ host, port }) => ({
      host,
      port,
      ...(await probe(host, port)),
    })),
  );
}

// This entry point runs inside the isolated probe container over stdin.
if (process.argv[1] === "-") {
  try {
    if (!(await verifyLocalTcp())) throw new Error("Local TCP control failed");
    const results = await probeRuntimeBoundary(Number(process.argv[2]));
    for (const { host, port, status, code } of results) {
      if (status === "denied") continue;
      const endpoint = host.includes(":")
        ? `[${host}]:${port}`
        : `${host}:${port}`;
      console.error(`Runtime network probe ${status} at ${endpoint} (${code})`);
      process.exitCode = 1;
    }
    if (!process.exitCode) console.log("RUNTIME_NETWORK_BOUNDARY_VERIFIED");
  } catch {
    console.error(
      "Runtime network probe could not verify its TCP control or targets",
    );
    process.exitCode = 1;
  }
}
