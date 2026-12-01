import { collectOwnerAlerts, deliverOwnerAlerts } from "./owner-alerts.js";
import { reconcileManagedEnrollment } from "./cloud-enrollment.js";
import { reconcileCloudWorkers } from "./cloud-workers.js";
import { reconcileCloudPower } from "./cloud-power.js";
import { reconcilePreviews } from "./previews.js";
import { scaleRunnerPool } from "./autoscaling.js";
import { reconcilePreflights } from "./workflow-preflight.js";
import { syncBlockedChecks } from "./blocked-checks.js";
import { autoCollectProvenance } from "./provenance.js";
import { evaluateTargets } from "./service-targets.js";
import { failureAutomation } from "./failure-automation.js";
import { configuredBuildCache } from "./build-cache.js";
import { database } from "@self-hosted-ci/database";
import {
  ConfigError,
  loadConfig,
} from "@self-hosted-ci/engine/config/config.loader";
import { GitHub } from "@self-hosted-ci/engine/github/github.client";
import pino from "pino";
import { envSchema } from "./config.js";
import { createApp } from "./app.js";
import { cipher } from "./crypto.js";
import { Scheduler } from "./scheduler.js";
import { runOperationalTasks } from "./backups.js";
import { GitHubSync } from "./github.js";
import { confirmOperations } from "./actions.js";
import {
  deliverNotifications,
  maintain,
  notificationTarget,
} from "./maintenance.js";
import {
  advanceWorkerRollout,
  reconcileWorkerApproval,
} from "./worker-rollout.js";
import { QueueSignals, coalescedTask } from "./queue-signals.js";
import { indexFailures } from "./failure-routes.js";
import { autoMigrate } from "./auto-migrate.js";
const env = envSchema.parse(process.env),
  db = database(env.DATABASE_URL),
  log = pino({
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "*.credential",
      "*.token",
      "*.jit",
    ],
  });
// Before anything uses the schema; a failed migration stops startup with a clear log line.
try {
  await autoMigrate(env, log);
} catch (error) {
  log.fatal(
    { error: error instanceof Error ? error.message : "unknown" },
    "Automatic migration failed; the schema is unchanged and the API will not start",
  );
  process.exit(1);
}
notificationTarget();
const github = (() => {
  if (!process.env.GITHUB_APP_ID) return undefined;
  try {
    return new GitHub(loadConfig(), undefined, env.GITHUB_RATE_LIMIT_RESERVE);
  } catch (error) {
    log.fatal(
      {
        configuration:
          error instanceof ConfigError
            ? error.message
            : "GitHub App configuration could not be initialized",
      },
      "GitHub App startup checks failed",
    );
    process.exit(1);
  }
})();
const scheduler = github
  ? new Scheduler(db, github, cipher(env.COMMAND_ENCRYPTION_KEY), {
      offlineSeconds: env.AGENT_OFFLINE_THRESHOLD_SECONDS,
    })
  : undefined;
const sync = github
  ? new GitHubSync(db, github, {
      activeSeconds: env.GITHUB_ACTIVE_POLL_SECONDS,
      idleSeconds: env.GITHUB_IDLE_POLL_SECONDS,
      hintBatch: env.GITHUB_HINT_BATCH_SIZE,
    })
  : undefined;
const signals = new QueueSignals();
const buildCache = configuredBuildCache(db, env);
const server = createApp(db, env, scheduler, sync, signals, buildCache).listen(
  env.PORT,
  () =>
    log.info(
      { port: env.PORT, scheduler: !!scheduler },
      "Control plane listening",
    ),
);
// SSE connections stay open; keep-alive stays above typical reverse-proxy idle limits.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
let busy = false,
  lastSync = 0,
  inventoryRequested = false,
  lastApproval = 0,
  stopping = false;
const schedulingTask = coalescedTask(
  async () => {
    if (!stopping) await scheduler?.tick();
  },
  () => log.warn("Scheduler tick failed; durable work will be retried"),
);
const hintTask = coalescedTask(
  async () => {
    if (!stopping && env.EVENT_DRIVEN_QUEUE) await sync?.syncHints();
  },
  () =>
    log.warn(
      "Targeted GitHub synchronization failed; durable hints will be retried",
    ),
);
const loop = async () => {
  if (busy || stopping) return;
  busy = true;
  try {
    if (sync && (inventoryRequested || Date.now() - lastSync > 10000)) {
      inventoryRequested = false;
      await sync.sync();
      await confirmOperations(db);
      lastSync = Date.now();
      schedulingTask.wake();
    }
    if (
      scheduler &&
      env.WORKER_RELEASE_PUBLIC_KEY_FILE &&
      env.WORKER_RELEASE_APPROVAL_FILE &&
      Date.now() - lastApproval >= 300_000
    ) {
      lastApproval = Date.now();
      await reconcileWorkerApproval(
        db,
        env.WORKER_RELEASE_PUBLIC_KEY_FILE,
        env.WORKER_RELEASE_APPROVAL_FILE,
      ).catch(() =>
        log.warn("Worker release approval could not be reconciled"),
      );
    }
    if (scheduler && env.WORKER_RELEASE_PUBLIC_KEY_FILE)
      await advanceWorkerRollout(
        db,
        cipher(env.COMMAND_ENCRYPTION_KEY),
        env.AGENT_OFFLINE_THRESHOLD_SECONDS,
      );
  } catch {
    log.error(
      "Control plane reconciliation failed; credentials and response data withheld",
    );
    await db.pool
      .query(
        `INSERT INTO github_sync_state(key,value) VALUES('health','{"ok":false}') ON CONFLICT(key) DO UPDATE SET value='{"ok":false}',updated_at=now();
         INSERT INTO scheduler_state(key,value) VALUES('github-failures','{"count":1}') ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('count',coalesce((scheduler_state.value->>'count')::int,0)+1),updated_at=now()`,
      )
      .catch(() => {});
  } finally {
    busy = false;
    if (inventoryRequested) queueMicrotask(() => void loop());
  }
};
const stopSignals = env.EVENT_DRIVEN_QUEUE
  ? signals.listen(
      db,
      (signal) => {
        if (signal === "github") hintTask.wake();
        else if (signal === "inventory") {
          if (sync) {
            inventoryRequested = true;
            void loop();
          }
        } else schedulingTask.wake();
      },
      () =>
        log.warn(
          "Queue notification listener unavailable; periodic reconciliation continues",
        ),
    )
  : undefined;
const reconcileQueue = () => {
  hintTask.wake();
  schedulingTask.wake();
};
const queueTimer = setInterval(
  reconcileQueue,
  env.QUEUE_RECONCILE_SECONDS * 1000,
);
const inventoryTimer = setInterval(() => void loop(), 5000);
reconcileQueue();
void loop();
let tasksBusy = false;
const taskTimer = setInterval(() => {
  if (tasksBusy || stopping) return;
  tasksBusy = true;
  void Promise.all([runOperationalTasks(db), deliverNotifications(db)])
    .catch(() => log.error("Operational task failed"))
    .finally(() => {
      tasksBusy = false;
    });
}, 5000);
const failureIndex = coalescedTask(
  async () => {
    if (!stopping) await indexFailures(db, sync);
  },
  () => log.warn("Failure indexing deferred"),
);
const failureTimer = setInterval(() => failureIndex.wake(), 30_000);
failureIndex.wake();
const cacheCleanup = coalescedTask(
  async () => {
    if (!stopping) await buildCache?.clean();
  },
  () => log.warn("Build cache cleanup deferred"),
);
const cacheTimer = setInterval(() => cacheCleanup.wake(), 60_000);
if (buildCache) cacheCleanup.wake();
const automation = coalescedTask(
  async () => {
    if (!stopping) await failureAutomation(db, env, sync);
  },
  () => log.warn("Failure automation deferred"),
);
const targets = coalescedTask(
  async () => {
    if (!stopping) await evaluateTargets(db);
  },
  () => log.warn("Service target evaluation deferred"),
);
const targetsTimer = setInterval(() => targets.wake(), 60_000);
targets.wake();
const provenance = coalescedTask(
  async () => {
    if (!stopping) await autoCollectProvenance(db, env, sync);
  },
  () => log.warn("Build provenance collection deferred"),
);
const provenanceTimer = setInterval(() => provenance.wake(), 60_000);
const blockedChecks = coalescedTask(
  async () => {
    if (!stopping) await syncBlockedChecks(db, env, sync);
  },
  () => log.warn("Blocked GitHub Checks reconciliation deferred"),
);
const blockedChecksTimer = setInterval(() => blockedChecks.wake(), 60_000);
const scaling = coalescedTask(
  async () => {
    if (!stopping && sync && Date.now() >= sync.github.blockedUntil) {
      await scaleRunnerPool(db, env, sync.github.c.instance?.name);
      await reconcileCloudPower(db, env);
    }
  },
  () => log.warn("Runner autoscaling deferred"),
);
const scalingTimer = setInterval(() => scaling.wake(), 60_000);
const cloudWorkers = coalescedTask(
  async () => {
    if (!stopping)
      await reconcileCloudWorkers(
        db,
        env,
        fetch,
        sync && Date.now() >= sync.github.blockedUntil
          ? (sync.github.c.instance?.name ?? "personal-ci")
          : undefined,
      );
  },
  () => log.warn("Managed Linode worker reconciliation deferred"),
);
const cloudWorkersTimer = setInterval(() => cloudWorkers.wake(), 30_000);
cloudWorkers.wake();
const enrollmentAbort = new AbortController();
const cloudEnrollment = coalescedTask(
  async () => {
    if (!stopping && sync)
      await reconcileManagedEnrollment(
        db,
        env,
        fetch,
        undefined,
        undefined,
        enrollmentAbort.signal,
      );
  },
  () => log.warn("Managed Linode enrollment deferred"),
);
const cloudEnrollmentTimer = setInterval(() => cloudEnrollment.wake(), 30_000);
cloudEnrollment.wake();
const previews = coalescedTask(
  async () => {
    if (!stopping) await reconcilePreviews(db, env, sync);
  },
  () => log.warn("Preview reconciliation deferred"),
);
const previewTimer = setInterval(() => previews.wake(), 15_000);
const ownerAlerts = coalescedTask(
  async () => {
    if (!stopping) {
      await collectOwnerAlerts(db, env);
      await deliverOwnerAlerts(db, env);
    }
  },
  () => log.warn("Repository owner alerts deferred"),
);
const ownerAlertTimer = setInterval(() => ownerAlerts.wake(), 30_000);
const preflight = coalescedTask(
  async () => {
    if (!stopping) await reconcilePreflights(db, env, sync);
  },
  () => log.warn("Workflow preflight deferred"),
);
const preflightTimer = setInterval(() => preflight.wake(), 60_000);
const automationTimer = setInterval(() => automation.wake(), 60_000);
const retention = setInterval(() => {
  void maintain(db).catch(() => log.error("Retention failed"));
}, 3600000);
void maintain(db).catch(() => log.error("Retention failed"));
async function shutdown() {
  stopping = true;
  clearInterval(queueTimer);
  clearInterval(inventoryTimer);
  stopSignals?.();
  clearInterval(retention);
  clearInterval(automationTimer);
  clearInterval(targetsTimer);
  clearInterval(provenanceTimer);
  clearInterval(blockedChecksTimer);
  clearInterval(preflightTimer);
  clearInterval(ownerAlertTimer);
  clearInterval(previewTimer);
  clearInterval(scalingTimer);
  clearInterval(cloudWorkersTimer);
  clearInterval(cloudEnrollmentTimer);
  enrollmentAbort.abort();
  clearInterval(cacheTimer);
  clearInterval(failureTimer);
  clearInterval(taskTimer);
  server.close();
  server.closeAllConnections?.();
  const timeout = setTimeout(() => process.exit(1), 30000);
  timeout.unref();
  // Durable state is already in PostgreSQL; waiting lets in-flight transactions finish and
  // releases advisory scheduler leadership with the session.
  while (
    busy ||
    tasksBusy ||
    schedulingTask.busy ||
    hintTask.busy ||
    failureIndex.busy ||
    cacheCleanup.busy ||
    targets.busy ||
    provenance.busy ||
    blockedChecks.busy ||
    preflight.busy ||
    ownerAlerts.busy ||
    previews.busy ||
    scaling.busy ||
    cloudWorkers.busy ||
    cloudEnrollment.busy ||
    automation.busy
  )
    await new Promise((r) => setTimeout(r, 100));
  await db.pool.end();
  clearTimeout(timeout);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
