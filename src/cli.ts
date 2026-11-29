#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeError } from "./runtime/readiness.js";
import { Command } from "commander";
import { resolve, dirname, join } from "node:path";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import { ConfigError, loadConfig, positiveId } from "./config/config.loader.js";
import { Store } from "./database/client.js";
import { detectHardware, capacity } from "./hardware/hardware.service.js";
import { Broker } from "./runtime/broker.client.js";
import { GitHub } from "./github/github.client.js";
import { Manager } from "./scheduler/scheduler.service.js";
import { serveBroker } from "./runtime/broker.server.js";
import { configSchema } from "./config/config.schema.js";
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
const configCommand = program
  .command("config")
  .description("Manage validated YAML configuration");
configCommand
  .command("show")
  .action(() => print(loadConfig(program.opts().config)));
for (const action of ["validate", "check"])
  configCommand.command(action).action(() => {
    loadConfig(program.opts().config);
    print({ valid: true });
  });
configCommand
  .command("init")
  .requiredOption("--owner <login>")
  .requiredOption("--installation-id <id>")
  .option(
    "--preset <preset>",
    "shared, dedicated, auto or low-resource",
    "auto",
  )
  .action((opts) => {
    const path = resolve(program.opts().config);
    const template = parse(
      readFileSync(
        new URL("../config/config.example.yaml", import.meta.url),
        "utf8",
      ),
    );
    template.github = {
      owner: opts.owner,
      installation_id: positiveId(opts.installationId, "installation ID"),
    };
    const preset =
      opts.preset === "auto"
        ? detectHardware(dirname(path)).cpu <= 2
          ? "low-resource"
          : "shared"
        : opts.preset;
    template.scheduler.maximum = 1;
    if (preset === "shared") {
      template.resources = {
        reserve_cpu: 2,
        reserve_memory_mb: 6144,
        minimum_free_disk_gb: 20,
        max_cpu_percent: 75,
        max_memory_percent: 80,
      };
    } else if (preset === "low-resource" || preset === "dedicated") {
      template.resources = {
        reserve_cpu: 0.5,
        reserve_memory_mb: 1536,
        minimum_free_disk_gb: 15,
        max_cpu_percent: 90,
        max_memory_percent: 85,
      };
      if (preset === "low-resource") template.scheduler.low_resource = "always";
    } else {
      throw new ConfigError(
        "Use shared, dedicated, auto or low-resource for --preset",
      );
    }
    writeFileSync(path, stringify(configSchema.parse(template)), {
      flag: "wx",
      mode: 0o600,
    });
    print({ path, preset });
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
program
  .command("runtime-ready")
  .description("Wait for the restricted broker socket to answer")
  .action(async () => {
    const broker = new Broker(loadConfig(program.opts().config).runtime.socket);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        if ((await broker.call({ op: "status" }, 1000)) === true) return;
      } catch (error) {
        if (
          error instanceof RuntimeError &&
          error.code !== "RUNTIME_BROKER_UNAVAILABLE"
        )
          throw error;
      }
      await delay(250);
    }
    throw new RuntimeError("RUNTIME_BROKER_UNAVAILABLE");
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
const repoCommand = program
  .command("repos")
  .description("Inspect and manage repository onboarding");
function repositoryRows({ c, store }: ReturnType<typeof context>) {
  return (
    store.db
      .prepare("SELECT id, name, eligible FROM repositories ORDER BY name")
      .all() as { id: number; name: string; eligible: number }[]
  ).map((repo) => {
    const name = repo.name.toLowerCase();
    const override = store.state(`repo-trust:${repo.id}:${name}`);
    return {
      ...repo,
      eligible: Boolean(repo.eligible),
      installation:
        store.state(`repo-installation:${repo.id}`) ?? "undiscovered",
      trusted:
        override === undefined
          ? c.repositories.trusted.some((item) => item.toLowerCase() === name)
          : override === "true",
    };
  });
}
function repoAction(fn: (x: ReturnType<typeof context>) => unknown) {
  return async () => {
    const x = context();
    try {
      await fn(x);
    } finally {
      x.store.close();
    }
  };
}
repoCommand.action(
  repoAction(({ store }) =>
    print(store.db.prepare("SELECT * FROM repositories LIMIT 200").all()),
  ),
);
repoCommand.command("list").action(repoAction((x) => print(repositoryRows(x))));
repoCommand.command("discover").action(
  repoAction(async (x) => {
    const unlock = managerLock(x.path + ".lock");
    try {
      await new GitHub(x.c).discover(x.store);
      print(repositoryRows(x));
    } finally {
      unlock();
    }
  }),
);
for (const action of ["trust", "untrust", "inspect", "status"])
  repoCommand.command(`${action} <repository>`).action((name: string) =>
    repoAction((x) => {
      const repo = repositoryRows(x).find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
      if (!repo) throw new ConfigError("Repository has not been discovered");
      const { store } = x;
      if (action === "trust" || action === "untrust") {
        const trusted = action === "trust";
        store.db
          .transaction(() => {
            if (
              trusted &&
              store.state(`repo-installation:${repo.id}`) !== "eligible"
            )
              throw new ConfigError(
                "Repository is unavailable or excluded by policy",
              );
            store.setState(
              `repo-trust:${repo.id}:${repo.name.toLowerCase()}`,
              String(trusted),
            );
            store.db
              .prepare(
                "UPDATE repositories SET eligible=?, last_poll=0 WHERE id=?",
              )
              .run(Number(trusted), repo.id);
            store.audit(`repository.${action}`, repo.name);
          })
          .immediate();
      }
      print(repositoryRows(x).find((item) => item.id === repo.id));
    })(),
  );
command("jobs", "List jobs", ({ store }) =>
  print(store.db.prepare("SELECT * FROM jobs LIMIT 200").all()),
);
command("diagnostics", "Explain scheduler backpressure", ({ store }) =>
  print({
    jobs: store.db
      .prepare("SELECT * FROM jobs ORDER BY seen DESC LIMIT 200")
      .all(),
    waiting: store.state("scheduler.waiting"),
    diagnostics: store.db
      .prepare(
        "SELECT key, value FROM system_state WHERE key LIKE 'unschedulable:%' OR key LIKE 'failure:%'",
      )
      .all(),
  }),
);
command("runners", "List runners", ({ store }) =>
  print(
    store.db
      .prepare("SELECT * FROM runners ORDER BY created DESC LIMIT 200")
      .all(),
  ),
);
command(
  "health",
  "Check database, scheduler and runtime health",
  async ({ store, broker }) => {
    const paused = store.state("paused") !== "false";
    const heartbeat = Number(store.state("heartbeat") ?? 0);
    const report = {
      database: store.db.pragma("quick_check", { simple: true }) === "ok",
      manager: Date.now() - heartbeat < 120_000,
      runtime: await broker.call({ op: "doctor" }).catch(() => false),
      githubLastSuccess: Number(store.state("github.lastSuccess") ?? 0),
      cleanupBacklog: store.db
        .prepare(
          "SELECT COUNT(*) AS count FROM system_state WHERE key LIKE 'cleanup:%'",
        )
        .get(),
      paused,
    };
    print(report);
    if (!report.database || !report.runtime || !report.manager)
      process.exitCode = 1;
  },
);
command("maintenance", "Apply bounded database retention", ({ c, store }) =>
  print(store.maintain(c.retention)),
);
const githubCommand = program
  .command("github")
  .description("Inspect GitHub API health");
githubCommand.command("status").action(
  repoAction(async ({ c, store }) => {
    await new GitHub(c).checkInstallation();
    print({
      authenticated: true,
      lastManagerSuccess: Number(store.state("github.lastSuccess") ?? 0),
    });
  }),
);
command("profiles", "List approved profiles", ({ c }) => print(c.profiles));
const imagesCommand = program
  .command("images")
  .description("Inspect configured runner images");
const imageList = repoAction(({ c }) =>
  print(
    Object.fromEntries(
      Object.entries(c.profiles).map(([key, profile]) => [key, profile.image]),
    ),
  ),
);
imagesCommand.action(imageList);
imagesCommand.command("list").action(imageList);
for (const action of ["verify", "status"])
  imagesCommand.command(action).action(
    repoAction(async ({ broker }) => {
      const images = await broker.call<{ image: string; verified: boolean }[]>({
        op: "images",
      });
      print(images);
      if (action === "verify" && images.some((image) => !image.verified))
        process.exitCode = 1;
    }),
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
program.parseAsync().catch((error: unknown) => {
  if (error instanceof RuntimeError || error instanceof ConfigError) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  console.error(
    "Operation failed. Check configuration, credentials, service health, and runtime verification.",
  );
  process.exitCode = 1;
});
