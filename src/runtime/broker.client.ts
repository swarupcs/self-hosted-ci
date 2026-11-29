import { request } from "node:http";
import { RuntimeError, runtimeErrorCode } from "./readiness.js";
import type { BrokerRequest, ContainerInfo } from "./broker.schema.js";
export class Broker {
  constructor(readonly socket: string) {}
  call<T = unknown>(data: BrokerRequest, timeout = 90000): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          path: "/",
          method: "POST",
          headers: { "content-type": "application/json" },
          timeout,
        },
        (res) => {
          let body = "";
          res.on("data", (b) => {
            body += b;
            if (body.length > 4 * 1024 * 1024)
              req.destroy(new RuntimeError("RUNTIME_PROTOCOL_ERROR"));
          });
          res.on("end", () => {
            try {
              const r = JSON.parse(body);
              if (r.ok === true) resolve(r.value);
              else {
                const code = runtimeErrorCode.safeParse(r.code);
                reject(
                  new RuntimeError(
                    code.success
                      ? code.data
                      : r.ok === false
                        ? "RUNTIME_OPERATION_REJECTED"
                        : "RUNTIME_PROTOCOL_ERROR",
                  ),
                );
              }
            } catch {
              reject(new RuntimeError("RUNTIME_PROTOCOL_ERROR"));
            }
          });
        },
      );
      req.on("timeout", () =>
        req.destroy(new RuntimeError("RUNTIME_BROKER_UNAVAILABLE")),
      );
      req.on("error", (error: NodeJS.ErrnoException) =>
        reject(
          error instanceof RuntimeError
            ? error
            : new RuntimeError(
                error.code === "EACCES" || error.code === "EPERM"
                  ? "RUNTIME_SOCKET_PERMISSION_DENIED"
                  : "RUNTIME_BROKER_UNAVAILABLE",
              ),
        ),
      );
      req.end(JSON.stringify(data));
    });
  }
  list(timeout?: number) {
    return this.call<ContainerInfo[]>({ op: "list" }, timeout);
  }
}
