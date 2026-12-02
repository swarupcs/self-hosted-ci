import {
  test,
  expect,
} from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../packages/database/src/migrations.js";
import type { Server } from "node:http";
import { database } from "../../packages/database/src/index.js";
import { createApp } from "../../apps/api/src/app.js";
import { csrfToken } from "../../apps/api/src/auth.js";
import { passwordHash, cipher, hash } from "../../apps/api/src/crypto.js";
import { Scheduler } from "../../apps/api/src/scheduler.js";
import type { GitHub } from "../../src/github/github.client.js";
import { code, timeStep } from "../../apps/api/src/totp.js";
import { releaseDocument } from "../../src/security/releases.js";
test.describe("dashboard with real isolated PostgreSQL API", () => {
  test.skip(
    !process.env.TEST_DATABASE_URL,
    "Requires an explicit disposable test database",
  );
  const schema = "ci_e2e_" + randomUUID().replaceAll("-", "");
  let server: Server;
  let releaseKeyDirectory: string | undefined;
  const releaseKeys = generateKeyPairSync("ed25519");
  const admin = database(
    process.env.TEST_DATABASE_URL ?? "postgresql://localhost/unused",
  );
  const url = new URL(
    process.env.TEST_DATABASE_URL ?? "postgresql://localhost/unused",
  );
  url.searchParams.set("options", `-csearch_path=${schema}`);
  const db = database(url.toString());
  test.beforeAll(async () => {
    releaseKeyDirectory = await mkdtemp(
      join(tmpdir(), "dashboard-worker-release-"),
    );
    const releaseKeyPath = join(releaseKeyDirectory, "public.pem");
    await writeFile(
      releaseKeyPath,
      releaseKeys.publicKey.export({ type: "spki", format: "pem" }),
    );
    await admin.pool.query(`CREATE SCHEMA ${schema}`);
    await migrate(db);
    await db.pool.query("INSERT INTO users VALUES($1,$2,$3,now())", [
      randomUUID(),
      "browser@example.com",
      await passwordHash("browser-test-password-only"),
    ]);
    // A scheduler with an inert GitHub client exercises switch previews without GitHub access.
    const github = {
      c: { instance: { name: "personal-ci" }, github: { owner: "owner" } },
      runners: async () => [],
      remove: async () => {},
    } as unknown as GitHub;
    server = createApp(
      db,
      {
        NODE_ENV: "test",
        PORT: 4015,
        DATABASE_URL: url.toString(),
        COMMAND_ENCRYPTION_KEY: "ab".repeat(32),
        WEB_ORIGINS: "http://localhost:3015",
        COOKIE_SAME_SITE: "lax",
        WORKER_RELEASE_PUBLIC_KEY_FILE: releaseKeyPath,
        CI_OWNER_ALERTS: JSON.stringify({
          "897": {
            team: "Runtime team",
            url: "https://receiver.example.test",
            secret: "synthetic-dashboard-owner-alert-signing-key",
          },
        }),
      },
      new Scheduler(db, github, cipher("ab".repeat(32))),
    ).listen(4015);
  });
  test.afterAll(async () => {
    if (server)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.pool.end();
    await admin.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.pool.end();
    if (releaseKeyDirectory)
      await rm(releaseKeyDirectory, { recursive: true, force: true });
  });
  test("signs in, enrolls a pending server, navigates and changes theme", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("No server selected")).toBeVisible();
    await page.getByRole("link", { name: "Scheduling", exact: true }).click();
    await page.getByRole("tab", { name: "Capacity" }).click();
    await page.getByRole("button", { name: "Edit scheduler settings" }).click();
    const editor = page.getByRole("dialog");
    const maximum = editor.getByRole("spinbutton", {
      name: "Maximum concurrent runners",
    });
    const previousMaximum = await maximum.inputValue();
    const nextMaximum = previousMaximum === "11" ? "12" : "11";
    await maximum.fill(nextMaximum);
    await editor.getByRole("button", { name: "Review changes" }).click();
    await expect(
      editor.getByRole("region", { name: "Review changes" }),
    ).toContainText(`${previousMaximum} → ${nextMaximum}`);
    const untouched = await db.pool.query(
      "SELECT value->>'maximum' AS maximum FROM system_settings WHERE key='scheduler'",
    );
    expect(untouched.rows[0].maximum).toBe(previousMaximum);
    const warn = page.waitForEvent("dialog");
    const back = page.goBack();
    const warning = await warn;
    expect(warning.message()).toContain("Discard unsaved changes");
    await warning.dismiss();
    await back;
    await expect(
      editor.getByRole("region", { name: "Review changes" }),
    ).toBeVisible();
    await editor.getByRole("button", { name: "Save changes" }).click();
    await expect(editor).toBeHidden();
    const saved = await db.pool.query(
      "SELECT value->>'maximum' AS maximum FROM system_settings WHERE key='scheduler'",
    );
    expect(saved.rows[0].maximum).toBe(nextMaximum);

    await page.getByRole("button", { name: "Search platform" }).click();
    await page
      .getByLabel("Search platform records")
      .fill("notification preferences");
    await page
      .getByRole("navigation", { name: "Matching settings" })
      .getByRole("link", { name: /Notification preferences/ })
      .click();
    await expect(
      page.getByRole("tab", { name: "Notifications" }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("button", { name: "Notification preferences" }),
    ).toBeVisible();

    await page.getByRole("link", { name: "Servers", exact: true }).click();
    await page.getByRole("button", { name: "Add server", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .fill("Browser test VPS");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Enrollment token — shown once")).toBeVisible();
    await expect(
      page.getByText("Browser test VPS", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Dismiss token" }).click();
    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileMenu = page.getByRole("button", { name: "Toggle navigation" });
    await mobileMenu.click();
    const more = page.getByRole("button", { name: "More tools" });
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(
      page.getByRole("link", { name: "Security", exact: true }),
    ).toBeHidden();
    await more.click();
    await page.getByRole("link", { name: "Security", exact: true }).click();
    await expect(mobileMenu).toHaveAttribute("aria-expanded", "false");
    await expect(
      page.getByRole("heading", { name: "Security", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: "../../.tools/dashboard-mobile.png",
      fullPage: true,
    });
  });
  test("runs a replay and submits latency targets and scheduler proposals from Planning", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("link", { name: "Planning", exact: true }).click();

    const replayTab = page.getByRole("tab", { name: "Replay and cost" });
    const targetsTab = page.getByRole("tab", { name: "Latency targets" });
    const policiesTab = page.getByRole("tab", { name: "Policy reviews" });
    await page.getByRole("button", { name: "Run replay" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Maximum concurrency").fill("7");
    await dialog.getByRole("button", { name: "Run replay" }).click();
    const comparison = page.getByRole("table", { name: "Replay comparison" });
    await expect(comparison).toBeVisible();

    await replayTab.focus();
    await replayTab.press("ArrowRight");
    await expect(targetsTab).toBeFocused();
    await expect(targetsTab).toHaveAttribute("aria-selected", "true");
    await expect(comparison).toBeHidden();
    await page.getByRole("button", { name: "Add target" }).click();
    await dialog.getByLabel("Target name").fill("browser-test-target");
    await dialog.getByLabel("Queue wait limit (seconds)").fill("90");
    await dialog.getByLabel("Provisioning limit (seconds)").fill("60");
    await dialog.getByLabel("Window (minutes)").fill("30");
    await dialog.getByLabel("Minimum jobs per window").fill("5");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(
      page.getByText("browser-test-target", { exact: true }),
    ).toBeVisible();

    await replayTab.click();
    await expect(comparison).toBeVisible();
    await replayTab.press("End");
    await expect(policiesTab).toBeFocused();
    await page.getByRole("button", { name: "Preview change" }).click();
    await dialog.getByLabel("Maximum concurrent runners").fill("7");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.getByRole("button", { name: "Request review" }).click();
    await dialog.getByLabel("Reason").fill("Review the browser test policy");
    const proposal = page.waitForResponse(
      (response) =>
        response.url().endsWith("/planning/policies") &&
        response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "Save changes" }).click();
    expect((await proposal).status()).toBe(201);
    await expect(
      page.getByText("Review the browser test policy", { exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    const policyLink = page
      .getByRole("region", { name: "Needs attention" })
      .getByRole("link", { name: "Review the browser test policy" });
    await policyLink.click();
    await expect(policiesTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("link", { name: "All policy proposals" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText("Review the browser test policy", { exact: true }),
    ).toBeVisible();
  });
  test("manages servers, switching, repositories, runners and sensitive operations", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const image = "ghcr.io/example/runner@sha256:" + "e".repeat(64);
    const cap = (architecture: string, verified = true) =>
      JSON.stringify({
        architecture,
        cpu: 4,
        memoryMb: 8192,
        availableMemoryMb: 6000,
        diskGb: 80,
        cpuPercent: 10,
        memoryPercent: 30,
        pressure: false,
        linux: true,
        cgroupV2: true,
        verified,
        runtimeStatus: verified
          ? undefined
          : {
              brokerResponsive: true,
              recovery: {
                phase: "exhausted",
                code: "SECURITY_VERIFICATION_FAILED",
                attempt: 5,
                lastAttemptAt: 1800000000,
                nextAttemptAt: null,
                lastVerifiedAt: 1799999000,
                lastCheckedAt: 1799999900,
              },
            },
        runtimeVerificationFailure: verified
          ? undefined
          : {
              invalidatedAt: "2026-06-10T15:37:41Z",
              changedInputs: ["routes", "dns"],
              unreadableInputs: ["firewall"],
            },
        images: [{ image, verified }],
      });
    const active = randomUUID(),
      standby = randomUUID(),
      profile = randomUUID();
    await db.pool.query(
      "INSERT INTO servers(id,name,mode,state,credential_hash,credential_expires_at,heartbeat_at,capabilities,configuration) VALUES($1,'Primary AMD64','shared','active','h1',now()+interval '30 days',now()+interval '1 hour',$3,$5),($2,'Standby ARM64','dedicated','standby','h2',now()+interval '30 days',now()+interval '1 hour',$4,$5)",
      [
        active,
        standby,
        cap("amd64"),
        cap("arm64", false),
        JSON.stringify({
          maximum: 1,
          reserveCpu: 1,
          reserveMemoryMb: 2048,
          minimumFreeDiskGb: 10,
          maxCpuPercent: 80,
          maxMemoryPercent: 80,
        }),
      ],
    );
    await db.pool.query(
      "UPDATE system_settings SET value=value||$1::jsonb WHERE key='scheduler'",
      [JSON.stringify({ activeServerId: active })],
    );
    await db.pool.query("UPDATE servers SET agent_state=$2 WHERE id=$1", [
      active,
      {
        runtimeStorage: {
          totalBytes: 80 * 1024 ** 3,
          availableBytes: 30 * 1024 ** 3,
          totalInodes: 100,
          freeInodes: 65,
          observedAt: Date.now(),
        },
        hostResources: {
          sampledAt: Date.now(),
          logicalCpus: 4,
          load: [0.2, 0.5, 0.7],
          memory: {
            total: 8 * 1024 ** 3,
            available: 6 * 1024 ** 3,
            cached: 0,
            buffers: 0,
            reclaimable: 0,
          },
          swap: {
            total: 1024 ** 3,
            free: 0,
            inPagesPerSecond: 0,
            outPagesPerSecond: 0,
          },
          pressure: {},
        },
      },
    ]);
    await db.pool.query(
      "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'node','amd64',$2,1.5,2048,4,30,true)",
      [profile, image],
    );
    await db.pool.query(
      'INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(7,\'private-app\',true,\'{"trusted":false,"enabled":false,"branches":["main"],"events":["push"]}\',\'{"private":true}\')',
    );
    await db.pool.query(
      "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(70,7,1,'queued','main','push',7,'{\"name\":\"CI\"}')",
    );
    await db.pool.query(
      'INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES(71,7,70,1,\'queued\',\'["self-hosted","linux","personal-ci","node"]\',\'{"name":"test"}\')',
    );
    await db.pool.query(
      "INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable) VALUES(71,'Repository is not trusted',true)",
    );
    await db.pool.query(
      "INSERT INTO runner_instances(name,server_id,repo_id,job_id,profile_id,state,cpu,memory_mb,disk_gb) VALUES('personal-ci-7-personal-ci-amd64-abcdefabcdef',$1,7,71,$2,'online',1.5,2048,4)",
      [active, profile],
    );
    await db.pool.query(
      "INSERT INTO runner_lifecycle_events(runner_name,state) VALUES('personal-ci-7-personal-ci-amd64-abcdefabcdef','reserved'),('personal-ci-7-personal-ci-amd64-abcdefabcdef','online')",
    );
    await page.goto("/");
    const email = page.getByLabel("Email", { exact: true });
    await email
      .or(page.getByRole("heading", { name: "Overview", exact: true }))
      .first()
      .waitFor();
    if (await email.isVisible()) {
      await email.fill("browser@example.com");
      await page
        .getByLabel("Password", { exact: true })
        .fill("browser-test-password-only");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(
      page.getByRole("link", { name: "Primary AMD64" }),
    ).toBeVisible();
    const attention = page.getByRole("region", { name: "Needs attention" });
    await expect(
      attention.getByRole("link", { name: "private-app · test" }),
    ).toHaveAttribute("href", "/jobs/71");
    await expect(
      attention.getByRole("link", { name: "Standby ARM64" }),
    ).toHaveAttribute("href", `/servers/${standby}?tab=health`);
    await attention.getByRole("link", { name: "View blocked jobs" }).click();
    const queue = page.getByLabel("Show jobs");
    await expect(queue).toHaveValue("blocked");
    await expect(
      page.getByRole("link", { name: "Review repository policy" }),
    ).toHaveAttribute("href", "/repositories/7");
    await queue.selectOption("waiting");
    await expect(
      page.getByText("No waiting jobs", { exact: true }),
    ).toBeVisible();
    await page.goBack();
    await expect(queue).toHaveValue("blocked");
    await page.getByRole("tab", { name: "Capacity" }).click();
    await expect(page.getByRole("tab", { name: "Capacity" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.reload();
    await expect(page.getByRole("tab", { name: "Capacity" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.goBack();
    await expect(queue).toHaveValue("blocked");

    // Server detail tabs and the switch preview blocks an unverified target.
    await page.goto("/servers/" + standby);
    await expect(
      page.getByRole("heading", { name: "Standby ARM64" }),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Health" }).click();
    const readiness = page.getByRole("region", { name: "Worker readiness" });
    await expect(
      readiness.getByText("Attention", { exact: true }),
    ).toBeVisible();
    await expect(readiness.getByText("Paused", { exact: true })).toBeVisible();
    await expect(
      readiness.getByText("Another worker · single mode"),
    ).toBeVisible();
    await expect(
      readiness.getByText("No approved profiles for arm64"),
    ).toBeVisible();
    await expect(
      page.getByText("Runtime and isolation verified"),
    ).toBeVisible();
    const recovery = page.getByRole("region", { name: "Runtime recovery" });
    await expect(
      recovery.getByText("Recovery failed. Administrator review required."),
    ).toBeVisible();
    await expect(
      recovery.getByText("SECURITY_VERIFICATION_FAILED", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Last network verification invalidation"),
    ).toBeVisible();
    await expect(
      page.locator('time[datetime="2026-06-10T15:37:41Z"]'),
    ).toContainText("15:37:41 UTC");
    await expect(page.getByText("Routes, DNS", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Firewall rules", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Switch active VPS" }).click();
    await expect(page.getByText("Target is not ready")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Confirm switch" }),
    ).toBeDisabled();
    await page.getByRole("button", { name: "Cancel" }).click();
    // Draining asks for confirmation and is accepted by the API.
    await page.goto("/servers/" + active);
    await page.getByRole("tab", { name: "Metrics" }).click();
    await expect(
      page.getByRole("heading", { name: "Host resources" }),
    ).toBeVisible();
    await expect(page.getByText("6.00 GiB of 8.00 GiB")).toBeVisible();
    await expect(page.getByText("0.0 in / 0.0 out pages/s")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Edit resource policy" }),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Health" }).click();
    await page.getByText("Maintenance preview", { exact: true }).click();
    await expect(
      page.getByText("30.00 GiB of 80.00 GiB available"),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Managed runner records" }),
    ).toBeVisible();
    await expect(
      readiness.getByText("This worker · single mode"),
    ).toBeVisible();
    await expect(readiness.getByText("1 of 1 verified on amd64")).toBeVisible();
    await expect(
      readiness.getByRole("list", { name: "Approved runner profiles" }),
    ).toContainText("node verified");
    await page.getByRole("button", { name: "Drain", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText(
      "let running jobs finish",
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Drain", exact: true })
      .click();
    await expect(page.getByText("Request accepted")).toBeVisible();
    await expect(page.getByText("draining").first()).toBeVisible();
    // Sensitive operations require recent authentication and retry after confirmation.
    await db.pool.query(
      "UPDATE sessions SET authenticated_at=now()-interval '1 day'",
    );
    await page.goto("/runners/personal-ci-7-personal-ci-amd64-abcdefabcdef");
    await expect(page.getByText("Lifecycle")).toBeVisible();
    await expect(page.getByText("reserved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Terminate" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Terminate", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Confirm your identity" }),
    ).toBeVisible();
    await page
      .getByRole("dialog")
      .getByLabel("Password")
      .fill("browser-test-password-only");
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Confirm" })
      .click();
    await expect(page.getByText("Request accepted")).toBeVisible();
    await expect(page.getByText("terminating").first()).toBeVisible();
    // Repository list explains eligibility; policy editor offers assignment controls.
    await page.goto("/repositories");
    await expect(page.getByText("private-app")).toBeVisible();
    await page.getByRole("button", { name: "Edit policy" }).click();
    await expect(page.getByLabel("Server assignment")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByLabel("Select private-app").check();
    await expect(page.getByText("1 selected")).toBeVisible();
    const search = page.getByRole("textbox", { name: "Search all records" });
    await search.fill("private-app");
    await expect(page).toHaveURL(/q=private-app/);
    const repositoryFilter = page.getByLabel("Filter by state");
    await repositoryFilter.selectOption("visibility:private");
    await page.reload();
    await expect(search).toHaveValue("private-app");
    await expect(repositoryFilter).toHaveValue("visibility:private");
    await page.goBack();
    await expect(repositoryFilter).toHaveValue("");
    await page
      .getByRole("button", { name: "Show details for private-app" })
      .click();
    await expect(
      page
        .getByText("ID", { exact: false })
        .filter({ has: page.locator("code", { hasText: /^7$/ }) }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Open repository" }).click();
    const repositoryTabs = page.getByRole("tablist", {
      name: "Repository sections",
    });
    await expect(repositoryTabs.getByRole("tab")).toHaveText([
      "Summary",
      "Runs",
      "Runner routing",
      "Settings",
    ]);
    await repositoryTabs.getByRole("tab", { name: "Runs" }).click();
    await expect(
      page.getByRole("heading", { name: "Recent jobs" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "test", exact: true }),
    ).toHaveAttribute("href", "/jobs/71");

    // Waiting reasons and permission-dependent workflow controls.
    await page.goto("/scheduling");
    await expect(
      page.getByText(
        "This repository needs to be trusted before its jobs can run here.",
      ),
    ).toBeVisible();
    await page.getByText("Advanced", { exact: true }).click();
    await expect(page.getByText("Repository is not trusted")).toBeVisible();
    await page.goto("/jobs/71");
    const waiting = page.getByRole("region", {
      name: "Why this job is waiting",
    });
    await expect(
      waiting.getByRole("link", { name: "Review repository policy" }),
    ).toBeVisible();
    await waiting.getByText("Scheduler details", { exact: true }).click();
    await expect(waiting.getByText("Repository is not trusted")).toBeVisible();
    const timing = page.getByRole("region", { name: "Job timing" });
    await expect(
      timing.getByText("terminating", { exact: true }),
    ).toBeVisible();
    await timing.getByText("Stage timestamps", { exact: true }).click();
    await expect(timing.getByText("reserved", { exact: true })).toBeVisible();

    await page.getByRole("link", { name: "Incident timeline" }).click();
    await expect(
      page.getByRole("heading", { name: "private-app · test", exact: true }),
    ).toBeVisible();
    await page.goto("/runs/70?tab=regression-report");
    await expect(
      page.getByRole("heading", { name: "CI regression report" }),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Test shards" }).click();
    await expect(
      page.getByRole("heading", { name: "Plan test shards" }),
    ).toBeVisible();
    await expect(
      page.getByText("Publish JUnit timings", { exact: false }),
    ).toBeVisible();
    await db.pool.query("UPDATE workflow_runs SET workflow_id=700 WHERE id=70");
    await db.pool.query(
      `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
       VALUES(700,7,700,1,'completed','success','main','push',7,'{}')`,
    );
    await db.pool.query(
      "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload) VALUES(700,1,'junit','suite','sample',$1)",
      [
        {
          cases: [7, 5, 2].map((seconds, index) => ({
            id: String(index).repeat(64),
            name: "spec " + index,
            seconds,
            outcome: "passed",
          })),
        },
      ],
    );
    await page.reload();
    await page.getByLabel("Parallel jobs").selectOption("2");
    await expect(page.getByText("saving 7 s", { exact: false })).toBeVisible();
    const shardDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download shard plan" }).click();
    expect((await shardDownload).suggestedFilename()).toBe(
      "run-70-shards.json",
    );
    await page.getByRole("tab", { name: "Release verification" }).click();
    await expect(
      page.getByRole("heading", { name: "Verified release artifacts" }),
    ).toBeVisible();
    await page.goto("/repositories/7?tab=runner-routing");
    await expect(
      page.getByRole("heading", { name: "Workflow preflight" }),
    ).toBeVisible();
    for (const [path, heading] of [
      ["/analytics", "Analytics"],
      ["/backups", "Backups"],
      ["/settings", "Settings"],
      ["/audit", "Audit logs"],
    ]) {
      await page.goto(path);
      await expect(
        page.getByRole("heading", { name: heading, exact: true }),
      ).toBeVisible();
    }
    await expect(page.getByText("server.drain").first()).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.getByLabel("Search platform records").fill("Standby");
    await expect(
      page.getByRole("link", { name: /Standby ARM64/ }),
    ).toBeVisible();
  });

  test("keeps the shell during navigation and dialogs open until closed", async ({
    page,
  }) => {
    await db.pool.query(
      "INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(8,'dialog-app',true,'{}','{}')",
    );
    await db.pool.query(
      "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(80,8,1,'queued','main','push',8,'{}')",
    );
    await db.pool.query(
      "INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES(81,8,80,1,'queued','[]','{}')",
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const sidebar = page.getByRole("navigation", { name: "Main navigation" });
    await expect(sidebar).toBeVisible();
    // Record any return of the full-screen session check, and mark the sidebar node.
    await page.evaluate(() => {
      const w = window as any;
      w.sessionChecks = 0;
      new MutationObserver(() => {
        if (document.body.textContent?.includes("Checking session"))
          w.sessionChecks++;
      }).observe(document.body, { childList: true, subtree: true });
      (document.querySelector("aside") as any).kept = true;
    });
    for (const name of ["Servers", "Audit logs", "Repositories"]) {
      if (name === "Audit logs")
        await sidebar.getByRole("button", { name: "More tools" }).click();
      await sidebar.getByRole("link", { name, exact: true }).click();
      await expect(
        page.getByRole("heading", { name, exact: true }),
      ).toBeVisible();
    }
    expect(
      await page.evaluate(() => ({
        sessionChecks: (window as any).sessionChecks,
        sameSidebar: !!(document.querySelector("aside") as any).kept,
      })),
    ).toEqual({ sessionChecks: 0, sameSidebar: true });

    // A row dialog keeps typed input through a data refresh and an outside click.
    const repository = page.getByRole("row").filter({ hasText: "dialog-app" });
    await repository.getByRole("button", { name: "Edit policy" }).click();
    const dialog = page.getByRole("dialog");
    const branches = dialog.getByLabel("Allowed branches");
    await branches.fill("main, release");
    await db.pool.query(
      "INSERT INTO jobs(id,repo_id,run_id,attempt,status,labels,metadata) VALUES(82,8,80,1,'queued','[]','{}')",
    );
    // Lists refresh every 15 seconds and after live events.
    await expect(page.locator("tr", { hasText: "dialog-app" })).toContainText(
      "2 queued",
      {
        timeout: 25000,
      },
    );
    await expect(dialog).toBeVisible();
    await expect(branches).toHaveValue("main, release");
    await page.mouse.click(5, 5);
    await page.waitForTimeout(500);
    await expect(dialog).toBeVisible();
    await expect(branches).toHaveValue("main, release");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      dialog.getByText("Discard your unsaved changes?"),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(dialog).toBeHidden();
  });

  test("shows deterministic failure diagnosis without an AI provider", async ({
    page,
  }) => {
    await db.pool.query(
      "INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(9,'diagnosis-app',true,$1,'{}')",
      [{ trusted: true, enabled: true, branches: ["main"], events: ["push"] }],
    );
    await db.pool.query(
      "INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata) VALUES(90,9,1,'completed','main','push',9,'{}')",
    );
    await db.pool.query(
      "INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata) VALUES(91,9,90,1,'completed','failure','[]',$1)",
      [
        JSON.stringify({
          name: "typecheck",
          check_run_id: "910",
          execution_visibility: "private",
          steps: [
            {
              number: 1,
              name: "Check TypeScript",
              status: "completed",
              conclusion: "failure",
            },
          ],
        }),
      ],
    );
    await db.pool.query(
      "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload) VALUES(90,1,'log','typecheck','91:output',$1)",
      [{ job_id: "91", check_run_id: "910", text: "Selected job output" }],
    );
    const headers = {
      "access-control-allow-origin": "http://localhost:3015",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-csrf-token",
      "access-control-allow-methods": "POST,OPTIONS",
    };
    await page.route("**/api/v1/jobs/91/log-preview", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      expect(route.request().postDataJSON()).toEqual({ attempt: 1 });
      await route.fulfill({
        headers,
        json: {
          attempt: 1,
          text: Array.from({ length: 130 }, (_, i) =>
            i === 128 ? "UNIQUE final line" : `Build output ${i + 1}`,
          ).join("\n"),
          capped: true,
        },
      });
    });
    await page.route("**/api/v1/jobs/91/log-search", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const { afterLine, ...request } = route.request().postDataJSON();
      expect(request).toEqual({ attempt: 1, query: "archive marker" });
      expect(afterLine === 0 || afterLine === 1200).toBe(true);
      await route.fulfill({
        headers,
        json: {
          attempt: 1,
          matches: [
            {
              line: afterLine ? 1400 : 1200,
              text: "archive marker " + (afterLine ? "second" : "first"),
            },
          ],
          capped: true,
          nextAfterLine: afterLine ? null : 1200,
        },
      });
    });
    await page.goto("/jobs/91");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const progress = page.getByRole("region", {
      name: "Workflow step progress",
    });
    await expect(progress.getByText("Check TypeScript")).toBeVisible();
    await page.getByText("Streamed job output", { exact: true }).click();
    await expect(
      page.getByText("[typecheck] Selected job output"),
    ).toBeVisible();
    const diagnosis = page.getByRole("region", { name: "Job diagnosis" });
    await expect(
      diagnosis.getByRole("heading", { name: "Failure cause unknown" }),
    ).toBeVisible();
    await expect(
      diagnosis.getByRole("button", { name: "Copy Codex prompt" }),
    ).toBeVisible();
    await expect(
      diagnosis.getByRole("link", { name: "Download diagnostic JSON" }),
    ).toBeVisible();
    const log = page.getByRole("region", { name: "Job log preview" });
    await log.getByRole("button", { name: "Load log preview" }).click();
    await expect(log.getByText("1–120 of 130 lines")).toBeVisible();
    await log.getByRole("button", { name: "Next log page" }).click();
    await expect(log.getByText("121–130 of 130 lines")).toBeVisible();
    await log
      .getByRole("searchbox", { name: "Search log lines" })
      .fill("unique");
    await expect(log.getByText("1–1 of 1 matching lines")).toBeVisible();
    await expect(log.getByLabel("Sanitized job output")).toHaveText(
      "129  UNIQUE final line",
    );
    await expect(
      log.getByText("The preview reached its size limit.", { exact: false }),
    ).toBeVisible();
    await log.getByText("Search archived log", { exact: true }).click();
    await log
      .getByRole("searchbox", { name: "Search text in archive" })
      .fill("archive marker");
    await log
      .getByRole("button", { name: "Search archive", exact: true })
      .click();
    await expect(log.getByLabel("Archived log matches")).toHaveText(
      "1200  archive marker first",
    );
    await log.getByRole("button", { name: "Next archive results" }).click();
    await expect(log.getByLabel("Archived log matches")).toHaveText(
      "1400  archive marker second",
    );
    await log.getByRole("button", { name: "Previous archive results" }).click();
    await expect(log.getByLabel("Archived log matches")).toHaveText(
      "1200  archive marker first",
    );
    await log.getByRole("button", { name: "Clear archive results" }).click();
    await expect(log.getByLabel("Archived log matches")).toBeHidden();
    await page.goto("/failures");
    await expect(
      page.getByRole("link", { name: "diagnosis-app · typecheck" }),
    ).toBeVisible();
    await expect(
      page.getByText("Disabled. Deterministic reports are available."),
    ).toBeVisible();

    await db.pool.query(
      "UPDATE workflow_runs SET status='in_progress' WHERE id=90",
    );
    await db.pool.query(
      "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload) VALUES(90,1,'log','typecheck','run-output',$1)",
      [{ text: "Selected run output" }],
    );
    await page.goto("/runs/90");
    await page
      .getByText("Streamed step output and JUnit results", { exact: true })
      .click();
    const runOutput = page.getByText("[typecheck] Selected run output");
    await expect(runOutput).toBeVisible();
    await db.pool.query("UPDATE repositories SET metadata=$1 WHERE id=9", [
      { visibilityPending: true },
    ]);
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Could not read CI observations." }),
    ).toBeVisible();
    await expect(runOutput).toHaveCount(0);
  });

  test("sets up two-step sign-in and signs in with a recovery code", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const signInWithPassword = async () => {
      await page
        .getByLabel("Email", { exact: true })
        .fill("browser@example.com");
      await page
        .getByLabel("Password", { exact: true })
        .fill("browser-test-password-only");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    };
    await page.goto("/settings");
    const email = page.getByLabel("Email", { exact: true });
    await email
      .or(page.getByRole("heading", { name: "Settings", exact: true }))
      .first()
      .waitFor();
    if (await email.isVisible()) await signInWithPassword();
    await page.getByRole("button", { name: "Set up two-step sign-in" }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("img", { name: "QR code for your authenticator app" }),
    ).toBeVisible();
    const secret = (await dialog.locator("code.secret").innerText()).replace(
      /s/g,
      "",
    );
    await dialog
      .getByLabel("Code from your app")
      .fill(code(secret, timeStep()));
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(
      dialog.getByRole("heading", { name: "Save your recovery codes" }),
    ).toBeVisible();
    const recovery = await dialog
      .getByRole("list", { name: "Recovery codes" })
      .locator("code")
      .allInnerTexts();
    expect(recovery).toHaveLength(10);
    await dialog.getByRole("button", { name: "I saved them" }).click();
    await expect(page.getByText("10 of 10 recovery codes left.")).toBeVisible();

    await page.getByRole("button", { name: "Sign out" }).click();
    await signInWithPassword();
    await expect(
      page.getByRole("heading", { name: "Two-step sign-in", exact: true }),
    ).toBeVisible();
    await page.getByLabel("Authentication code").fill("000000");
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByText("That code is not valid")).toBeVisible();
    await page.getByLabel("Authentication code").fill(recovery[0]!);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(
      page.getByRole("heading", { name: "Settings", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("9 of 10 recovery codes left.")).toBeVisible();

    // Turn it off again so the account is left as it was.
    await page.getByRole("button", { name: "Turn off" }).click();
    await page
      .getByRole("dialog")
      .getByLabel("Authentication code")
      .fill(recovery[1]!);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Confirm" })
      .click();
    await expect(
      page.getByRole("button", { name: "Set up two-step sign-in" }),
    ).toBeVisible();
  });
  test("previews repository exposure, applies policy and displays a blocked public preference", async ({
    page,
  }) => {
    const id = 919450;
    await db.pool.query(
      `INSERT INTO repositories(id,name,eligible,metadata,policy)
       VALUES($1,'public-example',false,'{"visibility":"public","private":false,"installed":true,"identityReasons":[]}',
         '{"trusted":false,"enabled":false,"branches":["main"],"events":["push"]}')`,
      [id],
    );
    await page.goto("/settings");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("tab", { name: "Repositories" }).click();
    await page.getByRole("button", { name: "Edit repository policy" }).click();
    await page
      .getByRole("combobox", { name: /^Visibility policy/i })
      .selectOption("private-and-public");
    await page
      .getByRole("combobox", { name: /^Public default runner/i })
      .selectOption("self-hosted");
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Policy preview" }),
    ).toBeVisible();
    await expect(
      page.getByText("public-example", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Apply repository policy" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Apply repository policy", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Policy preview" }),
    ).toHaveCount(0);
    await page.goto(`/repositories/${id}`);
    await expect(
      page.getByRole("heading", { name: "Effective repository policy" }),
    ).toBeVisible();
    await expect(
      page.getByText("Public self-hosted execution is disabled in Settings", {
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Change eligibility" }).click();
    await page
      .getByRole("combobox", { name: /^Override/ })
      .selectOption("deny");
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await expect(
      page.getByText("Repository eligibility was explicitly denied", {
        exact: true,
      }),
    ).toBeVisible();
  });
  test("checks setup, triages the queue and investigates a saved workflow run", async ({
    page,
  }) => {
    const repository = 870;
    await db.pool.query(
      `INSERT INTO repositories(id,name,eligible,metadata,policy)
       VALUES($1,'investigation-fixture',true,'{"private":true}','{"trusted":false,"enabled":false,"branches":["main"],"events":["push"]}')`,
      [repository],
    );
    await db.pool.query(
      `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
       VALUES(8701,$1,870,1,'queued',NULL,'main','push',$1,'{"name":"Investigate CI"}'),
       (8702,$1,870,1,'completed','success','main','push',$1,'{}')`,
      [repository],
    );
    await db.pool.query(
      `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata)
       VALUES(8703,$1,8701,1,'queued',NULL,'["self-hosted","personal-ci"]','{"name":"build"}'),
       (8704,$1,8702,1,'completed','success','[]','{"name":"build"}')`,
      [repository],
    );
    await db.pool.query(
      "INSERT INTO job_scheduling_decisions(job_id,reason,unschedulable) VALUES(8703,'No approved runner profile matches fixture',true)",
    );
    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText(/Setup checklist · .* ready/)).toBeVisible();
    await expect(
      page.getByText("Configure the GitHub App on the control plane.", {
        exact: false,
      }),
    ).toBeVisible();
    await page.goto("/scheduling");
    await expect(
      page.getByRole("heading", { name: "Queue triage" }),
    ).toBeVisible();
    await page.getByText(/Runner profile or image · 1 queued/).click();
    await expect(
      page
        .getByRole("link", {
          name: "investigation-fixture · build",
          exact: true,
        })
        .first(),
    ).toHaveAttribute("href", "/jobs/8703");
    await page.goto("/incidents/8703");
    const report = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Download incident report" })
      .click();
    expect((await report).suggestedFilename()).toBe("ci-incident-8703.md");
    await page.goto("/runs/8701?tab=compare-runs");
    await page.getByLabel("Compare with").selectOption("8702:1");
    await expect(
      page.getByRole("table", { name: "Job changes from baseline to current" }),
    ).toContainText("success → queued");
    await page.getByRole("button", { name: "Save run", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Remove saved run" }),
    ).toBeVisible();
    await page.goto("/runs");
    await page.getByText("Saved runs · 1", { exact: true }).click();
    await expect(
      page
        .getByRole("link", {
          name: "investigation-fixture · Investigate CI",
          exact: true,
        })
        .first(),
    ).toHaveAttribute("href", "/runs/8701");
  });

  test("reviews CI health, estimates runner costs and downloads the weekly summary", async ({
    page,
  }) => {
    const repo = 871,
      worker = randomUUID(),
      profile = randomUUID();
    await db.pool.query(
      "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES($1,'health-fixture',true,'{}','{}')",
      [repo],
    );
    await db.pool.query(
      `INSERT INTO workflow_runs(id,repo_id,workflow_id,attempt,status,conclusion,branch,event,head_repo_id,metadata)
        VALUES(8711,$1,871,1,'completed','failure','main','push',$1,
        jsonb_build_object('name','Health checks','created_at',now()-interval '2 hours','head_sha',repeat('a',40)))`,
      [repo],
    );
    await db.pool.query(
      "UPDATE workflow_runs SET attempt=2,conclusion='success' WHERE id=8711",
    );
    await db.pool.query(
      `INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,runner_id,metadata)
        VALUES(8712,$1,8711,2,'completed','success','[]',871100,
         jsonb_build_object('name','build','queued_at',now()-interval '2 hours',
          'started_at',now()-interval '90 minutes','completed_at',now()-interval '1 hour'))`,
      [repo],
    );
    await db.pool.query(
      "INSERT INTO servers(id,name,mode,state,configuration,capabilities) VALUES($1,'cost-fixture','dedicated','standby','{}','{}')",
      [worker],
    );
    await db.pool.query(
      "INSERT INTO runner_profiles(id,name,architecture,image,cpu,memory_mb,disk_gb,timeout_minutes,approved) VALUES($1,'health-cost','arm64',$2,1,2048,8,20,true)",
      [profile, "ghcr.io/example/runner@sha256:" + "a".repeat(64)],
    );
    await db.pool.query(
      `INSERT INTO runner_instances(name,server_id,repo_id,job_id,actual_job_id,profile_id,github_id,state,cpu,memory_mb,disk_gb,started_at,completed_at)
        VALUES('health-cost',$1,$2,8712,8712,$3,871100,'destroyed',1,2048,8,now()-interval '90 minutes',now()-interval '1 hour')`,
      [worker, repo, profile],
    );
    for (const [attempt, outcome] of [
      [1, "failed"],
      [2, "passed"],
    ] as const) {
      await db.pool.query(
        "INSERT INTO ci_observations(run_id,attempt,kind,source,key,payload) VALUES(8711,$1,'junit','tests','report',$2)",
        [
          attempt,
          {
            cases: [{ id: "b".repeat(64), name: "Health check spec", outcome }],
          },
        ],
      );
    }
    await page.goto("/analytics?tab=ci-health");
    await page.getByLabel("Email", { exact: true }).fill("browser@example.com");
    await page
      .getByLabel("Password", { exact: true })
      .fill("browser-test-password-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("table", { name: "Workflow trends" }),
    ).toContainText("health-fixture · Health checks");
    await expect(
      page.getByRole("table", { name: "Flaky-test evidence" }),
    ).toContainText("Health check spec");
    await page.getByLabel("CI health repository").selectOption(String(repo));
    await page.getByLabel("CI health report period").selectOption("30");
    await expect(page).toHaveURL(/repository=871.*days=30/);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy report link" }).click();
    await expect(page.getByText("Report link copied")).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(page.url());
    await page.goto(copied);
    await expect(page.getByLabel("CI health repository")).toHaveValue("871");
    await expect(page.getByLabel("CI health report period")).toHaveValue("30");
    const csv = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download workflow CSV" }).click();
    expect((await csv).suggestedFilename()).toBe("ci-workflows-30d.csv");
    await page.getByLabel("Self-hosted rate per hour").fill("2");
    await page.getByLabel("GitHub-hosted rate per minute").fill("0.2");
    await expect(page.getByText("$5.00", { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download weekly summary" }).click();
    expect((await download).suggestedFilename()).toMatch(
      /^ci-weekly-\d{4}-\d{2}-\d{2}\.md$/,
    );
  });

  test("filters, acknowledges and checks delivery for an owner alert", async ({
    page,
  }) => {
    const repo = "897";
    await db.pool.query(
      "INSERT INTO repositories(id,name,eligible,metadata,policy) VALUES($1,'alert-fixture',true,'{}','{}')",
      [repo],
    );
    const first = {
      id: "8970",
      repo,
      workflow: "1",
      name: "Owner build",
      branch: "main",
      attempt: 1,
      finished: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      conclusion: "failure",
    };
    const recovered = {
      ...first,
      id: "8972",
      workflow: "2",
      name: "Recovered tests",
    };
    await db.pool.query(
      `INSERT INTO scheduler_state(key,value) VALUES
        ('ci-owner-alert:group:897:1:main',$1),('ci-owner-alert:group:897:2:main',$2),
        ('ci-owner-alert:delivery:897:8970:1:ci.failure.opened',$3)`,
      [
        { first, last: first, count: 2, open: true },
        {
          first: recovered,
          last: { ...recovered, id: "8973", conclusion: "success" },
          count: 1,
          open: false,
        },
        {
          alert: {
            event: "ci.failure.opened",
            run: first,
            incident: "897:8970:1",
            failures: 2,
          },
          attempts: 1,
        },
      ],
    );
    const token = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at)
       SELECT id,$1,$2,now()+interval '1 hour' FROM users WHERE email='browser@example.com'`,
      [hash(token), hash(csrfToken(token, "ab".repeat(32)))],
    );
    await page.context().addCookies([
      {
        name: "ci_session",
        value: token,
        httpOnly: true,
        url: "http://localhost:4015",
      },
    ]);
    await page.goto("/incidents?tab=owner-alerts");
    await expect(
      page.getByRole("heading", { name: "Owner alert inbox" }),
    ).toBeVisible();
    await page
      .getByLabel("Filter by repository", { exact: true })
      .selectOption(repo);
    const age = page.getByLabel("Filter by open duration");
    await age.selectOption("24h");
    await expect(
      page.getByText("No alerts match these filters."),
    ).toBeVisible();
    await age.selectOption("1h");
    await expect(page.getByText("alert-fixture · Owner build")).toBeVisible();
    await page.getByText("Webhook delivery", { exact: true }).click();
    await expect(page.getByText("retrying", { exact: true })).toBeVisible();
    await page
      .getByRole("button", { name: "Acknowledge", exact: true })
      .click();
    const editor = page.getByRole("dialog", {
      name: "Acknowledge owner alert",
    });
    await editor.getByRole("button", { name: "Acknowledge alert" }).click();
    await expect(
      page.getByRole("button", { name: "Remove acknowledgement" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Remove acknowledgement" }).click();
    await page
      .getByRole("button", { name: "Acknowledge", exact: true })
      .click();
    await editor
      .getByLabel("Handoff note")
      .fill("Looking into the runtime failure.");
    await editor.getByRole("button", { name: "Acknowledge alert" }).click();
    await expect(editor).toBeHidden();
    await page.getByText("Incident activity", { exact: true }).click();
    await expect(
      page.getByText("First failure recorded", { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText("Acknowledgement removed", { exact: false }),
    ).toBeVisible();
    const handoff = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download handoff" }).click();
    expect((await handoff).suggestedFilename()).toBe(
      "ci-owner-alert-897-8970-1.md",
    );

    await page
      .getByLabel("Filter by alert status", { exact: true })
      .selectOption("acknowledged");
    await expect(
      page.getByText("Looking into the runtime failure.", { exact: false }),
    ).toBeVisible();
    await page
      .getByLabel("Filter by alert status", { exact: true })
      .selectOption("recovered");
    await expect(
      page.getByText("alert-fixture · Recovered tests"),
    ).toBeVisible();
  });

  test("approves a signed manifest file and stages it from the worker catalog", async ({
    page,
  }) => {
    const worker = randomUUID();
    const token = randomUUID();
    const document = releaseDocument.parse({
      id: randomUUID(),
      architecture: "amd64",
      version: "0.2.0",
      sequence: 7,
      sha256: "a".repeat(64),
      artifactUrl:
        "https://github.com/example/ci/releases/download/v2/worker.tar.gz",
      artifactBytes: 100,
      build: {
        architecture: "amd64",
        commit: "b".repeat(40),
        nodeMajor: 24,
        nodeAbi: 137,
        glibc: "2.39",
      },
    });
    const signature = sign(
      null,
      Buffer.from(JSON.stringify(document)),
      releaseKeys.privateKey,
    ).toString("base64");
    await db.pool.query(
      `INSERT INTO servers(id,name,mode,state,configuration,capabilities,agent_state)
       VALUES($1,'Release catalog worker','dedicated','paused','{}',$2,$3)`,
      [
        worker,
        { architecture: "amd64" },
        { upgradeReady: true, scheduling: "paused" },
      ],
    );
    await db.pool.query(
      `INSERT INTO sessions(user_id,token_hash,csrf_hash,expires_at)
       SELECT id,$1,$2,now()+interval '1 hour' FROM users WHERE email='browser@example.com'`,
      [hash(token), hash(csrfToken(token, "ab".repeat(32)))],
    );
    await page.context().addCookies([
      {
        name: "ci_session",
        value: token,
        httpOnly: true,
        url: "http://localhost:4015",
      },
    ]);
    await page.goto("/scheduling?tab=worker-upgrades");
    await page
      .getByRole("button", { name: "Approve release", exact: true })
      .click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel("Signed manifest files").setInputFiles({
      name: "worker-amd64.manifest.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ document, signature })),
    });
    await editor.getByLabel("Workers").fill(worker);
    await editor.getByRole("button", { name: "Save changes" }).click();
    await expect(editor).toBeHidden();
    await expect(page.getByText("0.2.0", { exact: true })).toBeVisible();

    await page.goto(`/servers/${worker}?tab=configuration`);
    await page
      .getByRole("button", { name: "Upgrade agent", exact: true })
      .click();
    await editor.getByLabel("Approved release").selectOption(document.id);
    await editor.getByRole("button", { name: "Stage upgrade" }).click();
    await expect(editor).toBeHidden();
    const { rows } = await db.pool.query(
      "SELECT payload FROM agent_commands WHERE server_id=$1 AND type='PREPARE_UPGRADE'",
      [worker],
    );
    expect(rows).toHaveLength(1);
    expect(cipher("ab".repeat(32)).open(rows[0].payload)).toEqual({
      type: "PREPARE_UPGRADE",
      release: { document, signature },
    });
  });

  test("opens the scoped operator console without administrator navigation", async ({
    page,
  }) => {
    const operator = randomUUID(),
      token = "operator-browser-fixture-token";
    await db.pool.query(
      "INSERT INTO operator_accounts(id,github_id,repositories) VALUES($1,812345,ARRAY['91'])",
      [operator],
    );
    await db.pool.query(
      "INSERT INTO operator_sessions(token_hash,operator_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [hash(token), operator],
    );
    await db.pool.query(
      "INSERT INTO repositories(id,name,eligible,policy,metadata) VALUES(91,'scoped-browser',true,'{}','{}')",
    );
    await db.pool
      .query(`INSERT INTO workflow_runs(id,repo_id,attempt,status,branch,event,head_repo_id,metadata)
      VALUES(910,91,1,'completed','main','push',91,'{}')`);
    await db.pool
      .query(`INSERT INTO jobs(id,repo_id,run_id,attempt,status,conclusion,labels,metadata)
      VALUES(911,91,910,1,'completed','failure','[]','{"name":"operator check"}')`);
    await page.context().addCookies([
      {
        name: "ci_operator_session",
        value: token,
        url: "http://localhost:4015",
        httpOnly: true,
      },
    ]);
    await page.goto("/settings");
    await expect(
      page.getByRole("heading", { name: "Repository CI" }),
    ).toBeVisible();
    await expect(
      page.getByText("scoped-browser · operator check"),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Settings", exact: true }),
    ).toHaveCount(0);
    await page.getByText("scoped-browser · operator check").click();
    await expect(page.getByRole("button", { name: "Retry job" })).toHaveCount(
      0,
    );
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toBeVisible();
  });
});
