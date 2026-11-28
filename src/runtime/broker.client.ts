import { request } from "node:http";
import type { BrokerRequest, ContainerInfo } from "./broker.schema.js";
export class Broker {
  constructor(readonly socket: string) {}
  call<T = unknown>(data: BrokerRequest): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          path: "/",
          method: "POST",
          headers: { "content-type": "application/json" },
          timeout: 90000,
        },
        (res) => {
          let body = "";
          res.on("data", (b) => {
            body += b;
            if (body.length > 4 * 1024 * 1024)
              req.destroy(new Error("Oversized broker response"));
          });
          res.on("end", () => {
            try {
              const r = JSON.parse(body);
              if (!r.ok) reject(new Error(r.error));
              else resolve(r.value);
            } catch {
              reject(new Error("Invalid broker response"));
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Broker timeout")));
      req.on("error", reject);
      req.end(JSON.stringify(data));
    });
  }
  list() {
    return this.call<ContainerInfo[]>({ op: "list" });
  }
}
