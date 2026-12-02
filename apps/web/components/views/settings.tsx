"use client";
import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Disclosure,
  Editor,
  Failure,
  KeyValues,
  Loading,
  Tabs,
  timeAgo,
} from "../ui";
import { RepositoryPolicySettings } from "./repository-policy";
import { Passkeys } from "./passkeys";
import { TwoStep } from "./two-step";

export function Settings() {
  const q = useQuery({
    queryKey: ["settings"],
    queryFn: () => request("settings"),
  });
  const sessions = useQuery({
    queryKey: ["sessions"],
    queryFn: () => request("auth/sessions"),
  });
  const prefs = useQuery({
    queryKey: ["notification-preferences"],
    queryFn: () => request("notification-preferences"),
  });
  const management = useQuery({
    queryKey: ["management"],
    queryFn: () => request("management"),
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const get = (key: string) => q.data.find((s: any) => s.key === key)?.value;
  const retention = get("retention") ?? {
    auditDays: 365,
    eventDays: 90,
    metricDays: 7,
    logDays: 7,
  };
  return (
    <Tabs
      label="Settings sections"
      tabs={[
        [
          "Account & sessions",
          <>
            <TwoStep />
            <Passkeys />
            <article className="panel">
              <h2>Sessions</h2>
              <ul className="list">
                {sessions.data?.items?.map((s: any) => (
                  <li key={s.id}>
                    <code>{s.id}</code>{" "}
                    <Badge value={s.method} tone="neutral" />{" "}
                    {s.current && <Badge value="this browser" tone="trusted" />}{" "}
                    <span className="muted">
                      signed in {timeAgo(s.authenticated_at)} · expires{" "}
                      {new Date(s.expires_at).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
              <Confirm
                label="Revoke all sessions"
                detail="This signs out every administrator session, including this browser. Requires recent authentication."
                run={() => request("auth/revoke-sessions", "POST", {})}
              />
            </article>
          </>,
        ],
        ["Repositories", <RepositoryPolicySettings />],
        [
          "Notifications",
          <article className="panel">
            <h2>Notifications</h2>
            <p className="muted">
              Choose which events appear in your alerts. Configure an HTTPS
              webhook in the backend to also send those alerts outside the app.
            </p>
            {prefs.data && (
              <Editor
                title="Notification preferences"
                label="Notification preferences"
                controlId="notification-preferences"
                reviewChanges
                initial={prefs.data}
                options={{
                  events: [
                    "runner.failed",
                    "server.switch.completed",
                    "server.switch.failed",
                    "server.switch.blocked",
                    "server.switch.forced",
                    "backup.completed",
                    "agent.enrolled",
                    "server.revoke",
                    "auth.login.failed",
                    "repository.trusted",
                    "scheduling.updated",
                    "service-target.breached",
                    "service-target.recovered",
                  ].map((v) => ({
                    value: v,
                    label:
                      (
                        {
                          "runner.failed": "Runner failed",
                          "server.switch.completed": "Server switch completed",
                          "server.switch.failed": "Server switch failed",
                          "server.switch.blocked": "Server switch blocked",
                          "server.switch.forced": "Server switch forced",
                          "backup.completed": "Backup completed",
                          "agent.enrolled": "Worker enrolled",
                          "server.revoke": "Server access revoked",
                          "auth.login.failed": "Sign-in failed",
                          "repository.trusted": "Repository trusted",
                          "scheduling.updated": "Scheduler settings changed",
                          "service-target.breached": "Latency target breached",
                          "service-target.recovered":
                            "Latency target recovered",
                        } as Record<string, string>
                      )[v] ?? v,
                  })),
                }}
                submit={(v) => request("notification-preferences", "PATCH", v)}
              />
            )}
          </article>,
        ],
        [
          "Data & system",
          <>
            <article className="panel">
              <h2>Retention</h2>
              <KeyValues
                entries={Object.entries(retention).map(([k, v]) => [
                  k,
                  String(v),
                ])}
              />
              <Editor
                title="Retention"
                label="Edit retention"
                controlId="data-retention"
                reviewChanges
                initial={retention}
                description="Raw telemetry is aggregated hourly before it is removed."
                submit={(v) => request("settings/retention", "PATCH", v)}
              />
            </article>
            <Disclosure title="System diagnostics">
              <KeyValues
                entries={[
                  [
                    "Policy signing key",
                    management.data?.policyPublicKey
                      ? "Configured"
                      : "Not configured",
                  ],
                  [
                    "Backups",
                    management.data?.backups ? "Configured" : "Not configured",
                  ],
                  [
                    "Restore validation",
                    management.data?.restoreValidation
                      ? "Configured"
                      : "Not configured",
                  ],
                  [
                    "Agent credential rotation",
                    `Automatic every ${management.data?.automaticRotationDays ?? 30} days`,
                  ],
                ]}
              />
              <p className="muted">
                Database credentials, the GitHub App key and encryption keys are
                configured through protected backend secrets and are never shown
                here.
              </p>
            </Disclosure>
          </>,
        ],
      ]}
    />
  );
}
export function Backups() {
  const list = useQuery({
    queryKey: ["backups"],
    queryFn: () => request("backups"),
    refetchInterval: 10000,
  });
  const capabilities = useQuery({
      queryKey: ["management"],
      queryFn: () => request("management"),
    }),
    tasks = useQuery({
      queryKey: ["tasks"],
      queryFn: () => request("tasks"),
      refetchInterval: 5000,
    }),
    settings = useQuery({
      queryKey: ["backup-settings"],
      queryFn: () => request("settings"),
    });
  const schedule = settings.data?.find((s: any) => s.key === "backups")
    ?.value ?? { enabled: false, intervalHours: 24 };
  return (
    <>
      <article className="panel">
        <h2>Encrypted PostgreSQL snapshots</h2>
        <p>
          Backups are encrypted into the configured private volume and
          optionally copied to S3-compatible storage. Verification restores only
          into a separate disposable database. Protect the encryption key
          separately.
        </p>
        <div className="actions">
          {capabilities.data?.backups ? (
            <Confirm
              label="Create backup"
              detail="Queue an encrypted database snapshot using the configured PostgreSQL backup role and private volume."
              run={() => request("backups", "POST", {})}
            />
          ) : (
            <p className="notice">
              Configure BACKUP_DIRECTORY and BACKUP_ENCRYPTION_KEY on the
              backend to enable backups.
            </p>
          )}
          <Editor
            title="Backup schedule"
            label="Schedule backups"
            initial={{
              enabled: schedule.enabled,
              intervalHours: schedule.intervalHours,
            }}
            submit={(v) => request("backup-schedule", "PATCH", v)}
          />
        </div>
        {!capabilities.data?.restoreValidation && (
          <p className="muted">
            Restore verification requires RESTORE_VALIDATION_DATABASE_URL ending
            in _restore_test.
          </p>
        )}
      </article>
      <article className="panel">
        <h2>History</h2>
        {list.data?.items?.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Created</th>
                  <th>State</th>
                  <th>Size</th>
                  <th>Off-host</th>
                  <th>Verified</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((b: any) => (
                  <tr key={b.id}>
                    <td>{new Date(b.created_at).toLocaleString()}</td>
                    <td>
                      <Badge value={b.state} />
                    </td>
                    <td>
                      {b.bytes ? `${(b.bytes / 1048576).toFixed(1)} MB` : "—"}
                    </td>
                    <td>{b.remote_location ? "Yes" : "No"}</td>
                    <td>
                      {b.verified_at ? timeAgo(b.verified_at) : "Not verified"}
                    </td>
                    <td>
                      {b.state === "completed" && (
                        <Confirm
                          label="Verify restore"
                          detail="Decrypt and restore this snapshot only into the configured disposable restore-validation database."
                          run={() =>
                            request(`backups/${b.id}/verify`, "POST", {})
                          }
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No backups recorded.</p>
        )}
      </article>
      <article className="panel">
        <h2>Operational tasks</h2>
        {tasks.data?.items?.length ? (
          <ul className="list">
            {tasks.data.items.map((t: any) => (
              <li key={t.id}>
                <code>{t.type}</code> <Badge value={t.state} />{" "}
                <span className="muted">{timeAgo(t.updated_at)}</span>{" "}
                {t.error && <span className="muted">{t.error}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No tasks.</p>
        )}
      </article>
    </>
  );
}
