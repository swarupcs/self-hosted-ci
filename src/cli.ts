#!/usr/bin/env node
import { Command } from "commander";
import { resolve, dirname, join } from "node:path";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { loadConfig } from "./config/config.loader.js";
import { Store } from "./database/client.js";
import { detectHardware, capacity } from "./hardware/hardware.service.js";
import { Broker } from "./runtime/broker.client.js";
import { GitHub } from "./github/github.client.js";
import { Manager } from "./scheduler/scheduler.service.js";
import { serveBroker } from "./runtime/broker.server.js";
import { managerLock } from "./utils/lock.js";
const program = new Command()
  .name("self-hosted-ci")
  .version("0.1.0")
  .option(
    "-c, --config <file>",
    "Configuration YAML",
    process.env.CONFIG_PATH ?? "/etc/self-hosted-ci/config.yaml",
  )
  .option(
    "--database <file>",
    "SQLite state",
    process.env.DATABASE_PATH ?? "/var/lib/self-hosted-ci/state.db",
  );
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
program
  .command("version")
  .description("Show installed version")
  .action(() => console.log(program.version()));
function context() {
  const c = loadConfig(program.opts().config);
  const path = resolve(program.opts().database);
  const store = new Store(path);
  return { c, path, store, broker: new Broker(c.runtime.socket) };
}
function command(
  name: string,
  description: string,
  fn: (x: ReturnType<typeof context>) => unknown,
) {
  program
    .command(name)
    .description(description)
    .action(async () => {
      const x = context();
      try {
        await fn(x);
      } finally {
        x.store.close();
      }
    });
}
program
  .command("validate")
  .description("Validate YAML without accessing credentials")
  .action(() => {
    loadConfig(program.opts().config);
    print({ valid: true });
  });
program
  .command("check-auth")
  .description("Check GitHub App installation access")
  .action(async () => {
    const github = new GitHub(loadConfig(program.opts().config));
    await github.checkInstallation();
    print({ github: true });
  });
program
  .command("runtime")
  .description("Run the restricted runtime broker")
  .action(async () => {
    await serveBroker(loadConfig(program.opts().config));
  });
command("start", "Run the manager", async ({ c, store, path, broker }) => {
  const unlock = managerLock(path + ".lock");
  try {
    const manager = new Manager(c, store, new GitHub(c), broker, dirname(path));
    for (const signal of ["SIGINT", "SIGTERM"])
      process.once(signal, () => {
        manager.stopping = true;
      });
    await manager.run();
  } finally {
    unlock();
  }
});
command("status", "Show infrastructure state", ({ store }) => {
  print({
    paused: store.state("paused") !== "false",
    heartbeat: Number(store.state("heartbeat") ?? 0),
    active: store.active(),
    hardware: store.db.prepare("SELECT * FROM host_capabilities").all(),
  });
});
command("hardware", "Detect effective host capacity", ({ path }) =>
  print(detectHardware(dirname(path))),
);
command("capacity", "Show resource budget", ({ c, path }) =>
  print(capacity(c, detectHardware(dirname(path)))),
);
command(
  "doctor",
  "Verify runtime security and credentials",
  async ({ c, broker, path }) => {
    const h = detectHardware(dirname(path));
    if (!h.linux || !h.cgroupV2)
      throw new Error("Linux with cgroup v2 required");
    const github = new GitHub(c);
    await github.checkInstallation();
    print({
      hardware: h,
      runtime: await broker.call({ op: "doctor" }),
      github: true,
    });
  },
);
for (const table of ["repositories", "jobs", "runners"])
  command(
    table === "repositories" ? "repos" : table,
    `List ${table}`,
    ({ store }) =>
      print(store.db.prepare(`SELECT * FROM ${table} LIMIT 200`).all()),
  );
command("profiles", "List approved profiles", ({ c }) => print(c.profiles));
command("images", "List approved immutable image references", ({ c }) =>
  print(
    Object.fromEntries(
      Object.entries(c.profiles).map(([k, p]) => [k, p.image]),
    ),
  ),
);
for (const action of ["pause", "resume", "drain"])
  command(
    action,
    action === "drain"
      ? "Pause scheduling and wait for active runners"
      : `${action} scheduling`,
    async ({ store }) => {
      store.setState("paused", action === "resume" ? "false" : "true");
      store.audit(`scheduler.${action}`, "CLI");
      if (action === "resume")
        for (const row of store.db
          .prepare("SELECT key FROM system_state WHERE key LIKE 'failure:%'")
          .all() as { key: string }[])
          store.setState(row.key, '{"count":0,"after":0}');
      if (action === "drain") {
        while (store.active().length) {
          const heartbeat = Number(store.state("heartbeat") ?? 0);
          if (Date.now() - heartbeat > 120000)
            throw new Error("Manager is not healthy; drain remains paused");
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      print({ paused: action !== "resume" });
    },
  );
for (const action of ["sync", "cleanup"])
  command(
    action,
    action === "sync" ? "Discover repositories" : "Reconcile managed resources",
    async ({ c, store, path, broker }) => {
      const unlock = managerLock(path + ".lock");
      try {
        const github = new GitHub(c);
        if (action === "sync") await github.discover(store);
        else {
          const manager = new Manager(c, store, github, broker, dirname(path));
          await manager.reconcile();
          await manager.reconcileOrphans();
        }
      } finally {
        unlock();
      }
    },
  );
program
  .command("backup")
  .requiredOption("--file <path>", "Destination SQLite backup")
  .description("Consistent state backup (credentials excluded)")
  .action(async (opts) => {
    const { store, path } = context();
    try {
      const target = resolve(opts.file);
      if (target === path || existsSync(target))
        throw new Error("Backup destination already exists");
      await store.db.backup(target);
      print({ file: target, credentialsIncluded: false });
    } finally {
      store.close();
    }
  });
program
  .command("restore")
  .requiredOption("--file <path>")
  .description("Restore SQLite state with manager stopped")
  .action(async (opts) => {
    const { store, path } = context();
    const unlock = managerLock(path + ".lock");
    try {
      if (store.active().length)
        throw new Error("Drain and cleanup runners before restoring");
      store.close();
      const source = resolve(opts.file);
      if (source === path)
        throw new Error("Source and destination must differ");
      const stage = mkdtempSync(join(dirname(path), ".restore-"));
      try {
        const stagedPath = join(stage, "state.db");
        const candidate = new Database(source, {
          readonly: true,
          fileMustExist: true,
        });
        try {
          if (
            candidate.pragma("user_version", { simple: true }) !== 1 ||
            candidate.pragma("integrity_check", { simple: true }) !== "ok" ||
            (candidate.pragma("foreign_key_check") as unknown[]).length
          )
            throw new Error("Backup is corrupt or has an unsupported schema");
          await candidate.backup(stagedPath);
        } finally {
          candidate.close();
        }
        const restored = new Store(stagedPath);
        try {
          restored.db.transaction(() => {
            restored.setState("paused", "true");
            restored.setState("heartbeat", "0");
            restored.db.exec(`
              UPDATE runners SET status='terminating' WHERE status NOT IN ('destroyed','failed');
              UPDATE repositories SET last_poll=0, active=0;
              UPDATE jobs SET status='completed' WHERE status IN ('queued','in_progress');
            `);
          })();
          await restored.db.backup(path);
        } finally {
          restored.close();
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
      print({ restored: true, paused: true });
    } finally {
      unlock();
    }
  });
program
  .command("upgrade")
  .requiredOption(
    "--release-directory <path>",
    "Independently verified release checkout",
  )
  .description("Drain and install a verified local release (root)")
  .action((opts) => {
    const result = spawnSync(
      "/bin/bash",
      ["/opt/self-hosted-ci/scripts/upgrade.sh"],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          RELEASE_DIRECTORY: resolve(opts.releaseDirectory),
        },
      },
    );
    if (result.error || result.status !== 0) process.exitCode = 1;
  });
program
  .command("logs")
  .description("Follow systemd manager logs")
  .action(() => {
    spawnSync("journalctl", ["-u", "self-hosted-ci", "-f"], {
      stdio: "inherit",
    });
  });
program.parseAsync().catch(() => {
  console.error(
    "Operation failed. Check configuration, credentials, service health, and runtime verification.",
  );
  process.exitCode = 1;
});
