import type { DB } from "@self-hosted-ci/database";
import type { PoolClient } from "pg";

const channel = "ci_queue_v1";
export type ControllerSignal = "github" | "scheduler" | "inventory";
export type QueueSignal = ControllerSignal | `worker:${string}`;

export async function notifyQueue(c: PoolClient, signal: QueueSignal) {
  await c.query("SELECT pg_notify($1,$2)", [channel, signal]);
}

/** Notifications accelerate durable work; no state lives in a notification. */
export class QueueSignals {
  private readonly waiting = new Map<string, () => void>();
  private stopListening?: () => void;
  connected = false;

  listen(db: DB, onWork: (signal: ControllerSignal) => void, warn: () => void) {
    let stopped = false;
    const listen = async () => {
      if (stopped) return;
      let client: PoolClient | undefined;
      let disconnect: (() => void) | undefined;
      try {
        client = await db.pool.connect();
        if (stopped) return;
        const closed = new Promise<void>((resolve) => {
          disconnect = resolve;
        });
        this.stopListening = disconnect;
        client.once("error", disconnect!);
        client.once("end", disconnect!);
        client.on("notification", (message) => {
          const signal = message.payload;
          if (message.channel !== channel) return;
          if (
            signal === "github" ||
            signal === "scheduler" ||
            signal === "inventory"
          )
            onWork(signal);
          else if (signal?.startsWith("worker:"))
            this.waiting.get(signal.slice(7))?.();
        });
        await client.query(`LISTEN ${channel}`);
        this.connected = true;
        onWork("github");
        onWork("scheduler");
        await closed;
      } catch {
        if (!stopped) warn();
      } finally {
        this.connected = false;
        this.stopListening = undefined;
        client?.release(true);
        for (const wake of this.waiting.values()) wake();
        if (!stopped) {
          const retry = setTimeout(() => void listen(), 3000);
          retry.unref();
        }
      }
    };
    void listen();
    return () => {
      stopped = true;
      this.stopListening?.();
    };
  }

  /** Subscribe before the durable claim so a commit cannot race past the waiter. */
  wait(server: string, ms: number, signal: AbortSignal) {
    if (!this.connected || this.waiting.has(server) || this.waiting.size >= 512)
      return;
    let close!: () => void;
    const done = new Promise<void>((resolve) => {
      close = resolve;
    });
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      this.waiting.delete(server);
      close();
    };
    const timer = setTimeout(wake, ms);
    this.waiting.set(server, wake);
    signal.addEventListener("abort", wake, { once: true });
    if (signal.aborted) wake();
    return {
      done,
      cancel: () => {
        if (this.waiting.get(server) === wake) wake();
      },
    };
  }
}

/** Coalesce bursts and rerun once when work arrived while the task was in flight. */
export function coalescedTask(run: () => Promise<void>, onError: () => void) {
  let busy = false;
  let pending = false;
  return {
    wake() {
      pending = true;
      if (busy) return;
      busy = true;
      void (async () => {
        try {
          while (pending) {
            pending = false;
            await run().catch(onError);
          }
        } finally {
          busy = false;
        }
      })();
    },
    get busy() {
      return busy;
    },
  };
}
