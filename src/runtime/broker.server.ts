import { createServer } from "node:http";
import { chmodSync, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { requestSchema } from "./broker.schema.js";
import { RuntimeError, withRuntimeAdmission } from "./readiness.js";
import { Docker } from "./docker.adapter.js";
import type { Config } from "../config/config.schema.js";
export async function serveBroker(c: Config) {
  const directory = statSync(dirname(c.runtime.socket));
  if (!directory.isDirectory() || (directory.mode & 0o027) !== 0)
    throw new Error(
      "Broker socket requires a private, non-group-writable directory",
    );
  const docker = new Docker(c);
  if (existsSync(c.runtime.socket))
    throw new Error(
      "Broker socket exists; systemd must remove stale runtime directory",
    );
  let pending = Promise.resolve();
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size > 70000) {
        res.writeHead(413).end();
        req.destroy();
      } else chunks.push(b);
    });
    req.on("end", () => {
      const operation = async () => {
        if (res.destroyed) return;
        try {
          const r = requestSchema.parse(
            JSON.parse(Buffer.concat(chunks).toString()),
          );
          let value: unknown;
          switch (r.op) {
            case "status":
              value = true;
              break;
            case "policy":
              value = docker.management.current();
              break;
            case "apply-policy":
              if ((await docker.list()).length)
                throw new Error("Drain containers before policy changes");
              value = docker.management.apply(r.policy);
              docker.invalidateImages();
              break;
            case "preload":
              value = await docker.preload(r.image);
              break;
            case "logs":
              value = await docker.logs(r.name, r.tail);
              break;
            case "resources":
              value = await docker.resources(r.names, r.io === true);
              break;
            case "doctor":
              value = await docker.doctor();
              break;
            case "images":
              value = await docker.images(r.refresh);
              break;
            case "list":
              value = await docker.list();
              break;
            case "create":
              value = await withRuntimeAdmission(() => docker.create(r));
              break;
            case "start":
              await withRuntimeAdmission(() => docker.start(r.name, r.jit));
              break;
            case "remove":
              await docker.remove(r.name, r.stoppedOnly);
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, value: value ?? null }));
        } catch (error) {
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              ok: false,
              ...(error instanceof RuntimeError ? { code: error.code } : {}),
              error:
                "Runtime operation rejected; check policy and runtime verification",
            }),
          );
        }
      };
      pending = pending.then(operation, operation);
    });
  });
  server.maxConnections = 16;
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(c.runtime.socket, () => {
      chmodSync(c.runtime.socket, 0o660);
      resolve();
    });
  });
  return server;
}
