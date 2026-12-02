"use client";
import {
  RepositoryPreviews,
  RepositoryOwnerAlerts,
} from "./repository-automation";
import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { request } from "../../lib/api";
import {
  Badge,
  Confirm,
  Disclosure,
  Editor,
  Empty,
  Failure,
  KeyValues,
  Loading,
  Tabs,
  timeAgo,
  type Options,
} from "../ui";
import { explainWait } from "../job-waiting";
import { WorkflowPreflight } from "./github-insights";
import { EffectiveRepositoryPolicy } from "./repository-policy";
import { AuditFor } from "./servers";

export function useServerOptions(): Options {
  const servers = useQuery({
    queryKey: ["server-options"],
    queryFn: () => request("servers?size=200"),
  });
  const profiles = useQuery({
    queryKey: ["profile-options"],
    queryFn: () => request("profiles?size=200"),
  });
  const list = (servers.data?.items ?? [])
    .filter((s: any) => !["revoked", "decommissioned"].includes(s.state))
    .map((s: any) => ({
      value: s.id,
      label: `${s.name} (${s.capabilities?.architecture ?? "unknown"})`,
    }));
  const names = [
    ...new Set<string>(
      (profiles.data?.items ?? [])
        .filter((p: any) => p.approved)
        .map((p: any) => p.name),
    ),
  ].map((n) => ({ value: n, label: n }));
  return {
    serverId: list,
    fallbackServerId: list,
    serverIds: list,
    profile: names,
    defaultProfile: names,
  };
}
export function policyDefaults(p: any) {
  return {
    trusted: !!p?.trusted,
    enabled: !!p?.enabled,
    paused: !!p?.paused,
    branches: p?.branches ?? ["main"],
    events: p?.events ?? ["push", "workflow_dispatch"],
    assignment: p?.assignment ?? (p?.serverId ? "dedicated" : "global"),
    serverId: p?.serverId ?? null,
    serverIds: p?.serverIds ?? [],
    fallbackServerId: p?.fallbackServerId ?? null,
    architectures: p?.architectures ?? ["amd64", "arm64"],
    maximum: p?.maximum ?? 1,
    priority: p?.priority ?? "normal",
    profile: p?.profile ?? null,
    timeoutMinutes: p?.timeoutMinutes ?? null,
  };
}
export function RepositoryActions({
  row,
  detail = false,
}: {
  row: any;
  detail?: boolean;
}) {
  const options = useServerOptions();
  return (
    <div className="actions">
      <Editor
        title={"Policy: " + row.name}
        label="Edit policy"
        primary={detail}
        reviewChanges
        description="Trust allows this repository's same-repository runs to use your servers. Strict single-active mode ignores repository server assignment."
        initial={policyDefaults(row.policy)}
        options={options}
        submit={(v) => request(`repositories/${row.id}/policy`, "PATCH", v)}
      />
      {!detail && <Link href={`/repositories/${row.id}`}>Open repository</Link>}
    </div>
  );
}
export function BulkRepositories({
  ids,
  clear,
}: {
  ids: string[];
  clear: () => void;
}) {
  const options = useServerOptions();
  const [bulkPreview, setBulkPreview] = useState<{
    changes: Record<string, unknown>;
    ids: string;
    items: any[];
  }>();
  if (!ids.length) return null;
  const run = async (changes: Record<string, unknown>) => {
    const r = await request("repositories/bulk", "POST", {
      ids,
      changes,
      confirm: true,
    });
    const failed = r.results.filter((x: any) => !x.ok);
    if (failed.length)
      toast.warning(
        `${failed.length} repositories were not updated: ${failed[0].error}`,
      );
    clear();
  };
  return (
    <div className="notice bulk">
      <strong>{ids.length} selected</strong>
      <div className="actions">
        <Confirm
          label="Trust"
          detail={`Trust ${ids.length} repositories. Only eligible private repositories can be trusted. Requires recent authentication.`}
          run={() => run({ trusted: true })}
        />
        <Confirm
          label="Untrust"
          detail={`Remove trust from ${ids.length} repositories. Queued jobs stop being provisioned.`}
          run={() => run({ trusted: false, enabled: false })}
        />
        <Confirm
          label="Enable CI"
          detail="Enable CI for the selected trusted repositories."
          run={() => run({ enabled: true })}
        />
        <Confirm
          label="Disable CI"
          detail="Disable CI for the selected repositories."
          run={() => run({ enabled: false })}
        />
        <Editor
          title="Bulk server assignment"
          label="Assign servers"
          options={options}
          initial={{ assignment: "global", serverId: null, serverIds: [] }}
          submit={(v) => run(v)}
        />
        <Editor
          title="Bulk profile and limits"
          label="Profile and limits"
          options={options}
          initial={{ profile: null, maximum: 1 }}
          submit={(v) => run(v)}
        />
        <Editor
          title="Preview bulk eligibility and routing"
          label="Eligibility and routing"
          description="Stage changes for the selected repositories. Public trust is reviewed individually."
          initial={{
            eligibilityOverride: "",
            runnerRouting: "",
            reconcileRouting: false,
          }}
          options={{
            eligibilityOverride: ["", "inherit", "allow", "deny"].map((v) => ({
              value: v,
              label: v || "Keep eligibility",
            })),
            runnerRouting: ["", "default", "self-hosted", "github-hosted"].map(
              (v) => ({ value: v, label: v || "Keep runner preference" }),
            ),
          }}
          submit={async (value) => {
            const changes = Object.fromEntries(
              Object.entries(value).filter(([, setting]) => !!setting),
            );
            const result = await request("repositories/bulk/preview", "POST", {
              ids,
              changes,
            });
            setBulkPreview({
              changes,
              ids: ids.join(","),
              items: result.items,
            });
          }}
        />
        <button onClick={clear}>Clear selection</button>
      </div>
      {bulkPreview?.ids === ids.join(",") && (
        <>
          <ul className="list">
            {bulkPreview.items.map((item) => (
              <li key={item.id}>
                {item.name ?? item.id} ·{" "}
                {item.error ??
                  `${item.before.override} → ${item.after.override} · ${item.before.effectiveRunner} → ${item.after.effectiveRunner}`}
              </li>
            ))}
          </ul>
          <Confirm
            label="Apply bulk changes"
            detail="Apply the changes shown above. Requires recent authentication."
            run={async () => {
              await run(bulkPreview.changes);
              setBulkPreview(undefined);
            }}
          />
        </>
      )}
    </div>
  );
}
export function RepositoryDetail({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["repository", id],
    queryFn: () => request(`repositories/${id}`),
    refetchInterval: 15000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data,
    r = d.repository,
    p = policyDefaults(r.policy);
  return (
    <>
      <p>
        <Link href="/repositories">← All repositories</Link>
      </p>
      <div className="page-subheading">
        <h2>{r.name}</h2>
        <p>
          <Badge
            value={
              r.metadata?.visibility ??
              (r.metadata?.private === false
                ? "public"
                : r.eligible
                  ? "private"
                  : "unknown")
            }
            tone="neutral"
          />{" "}
          <Badge
            value={
              r.eligible
                ? p.trusted
                  ? "trusted"
                  : "needs review"
                : "ineligible"
            }
          />{" "}
          {p.enabled && <Badge value="CI enabled" tone="trusted" />}{" "}
          {p.paused && <Badge value="paused" />}
          {r.metadata?.html_url && (
            <a href={r.metadata.html_url} target="_blank" rel="noreferrer">
              {" "}
              Open on GitHub
            </a>
          )}
        </p>
      </div>
      <Tabs
        label="Repository sections"
        aliases={{
          overview: "summary",
          workflows: "runs",
          jobs: "runs",
          "runner-history": "runs",
          caches: "settings",
          onboarding: "settings",
          configuration: "settings",
          "policy-history": "settings",
          audit: "settings",
        }}
        tabs={[
          [
            "Summary",
            <>
              <section className="panel">
                <h3>Repository status</h3>
                <KeyValues
                  entries={[
                    ["Queued jobs", d.counts.queued],
                    ["Running jobs", d.counts.running],
                    [
                      "Eligibility",
                      r.eligible
                        ? "Eligible"
                        : (r.metadata?.eligibility ?? []).join(" · ") ||
                          "Not eligible",
                    ],
                    ["Default branch", r.metadata?.default_branch],
                    ["Last synchronized", timeAgo(r.updated_at)],
                    ["Runner profile", p.profile ?? "From workflow labels"],
                  ]}
                />
                <Link href={`/repositories/${id}?tab=runs`}>
                  View runs and jobs
                </Link>
              </section>
              <RepositoryPreviews id={id} />
              <RepositoryOwnerAlerts id={id} />
              <EffectiveRepositoryPolicy id={id} />
            </>,
          ],
          [
            "Runs",
            <>
              <section className="panel">
                <h3>Recent runs</h3>
                {d.runs.length ? (
                  <ul className="list">
                    {d.runs.map((run: any) => (
                      <li key={run.id}>
                        <Link href={`/runs/${run.id}`}>
                          {run.metadata?.name ?? run.id}
                        </Link>{" "}
                        <Badge value={run.conclusion ?? run.status} />{" "}
                        <span className="muted">
                          {run.branch} · {timeAgo(run.updated_at)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty title="No runs yet">
                    Trigger a workflow on GitHub and check back after
                    synchronization.
                  </Empty>
                )}
              </section>
              <section className="panel">
                <h3>Recent jobs</h3>
                {d.jobs.length ? (
                  <ul className="list">
                    {d.jobs.map((job: any) => (
                      <li key={job.id}>
                        <Link href={`/jobs/${job.id}`}>
                          {job.metadata?.name ?? job.id}
                        </Link>{" "}
                        <Badge value={job.conclusion ?? job.status} />
                        {job.status === "queued" && job.waiting_reason && (
                          <p className="muted">
                            {explainWait(job.waiting_reason, id).text}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    Jobs appear here after GitHub reports them.
                  </p>
                )}
              </section>
              <Disclosure title={`Workflows (${d.workflows.length})`}>
                {d.workflows.length ? (
                  <ul className="list">
                    {d.workflows.map((workflow: any) => (
                      <li key={workflow.id}>
                        <Link href={`/workflows/${workflow.id}`}>
                          {workflow.name}
                        </Link>{" "}
                        <Badge value={workflow.state} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    Add a workflow under .github/workflows and sync the
                    repository.
                  </p>
                )}
              </Disclosure>
              <Disclosure title="Runner history">
                {d.runners.length ? (
                  <ul className="list">
                    {d.runners.map((runner: any) => (
                      <li key={runner.name}>
                        <Link
                          href={`/runners/${encodeURIComponent(runner.name)}`}
                        >
                          {runner.name}
                        </Link>{" "}
                        <Badge value={runner.state} /> {runner.failure_reason}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">
                    Runner history appears after a job uses a self-hosted
                    runner.
                  </p>
                )}
              </Disclosure>
            </>,
          ],
          [
            "Runner routing",
            <>
              <WorkflowPreflight id={id} />
              <RepositoryRouting id={id} />
            </>,
          ],
          [
            "Settings",
            <>
              <section className="panel">
                <h3>Execution policy</h3>
                <KeyValues
                  entries={[
                    ["Server assignment", p.assignment],
                    ["Concurrent jobs", p.maximum],
                  ]}
                />
                <RepositoryActions row={r} detail />
              </section>
              <Disclosure title="Onboarding">
                <Onboarding id={id} />
              </Disclosure>
              <Disclosure title="Build cache">
                <BuildCacheSettings id={id} />
                <RepositoryCache id={id} />
              </Disclosure>
              <Disclosure title="Advanced configuration and history">
                <h3>Raw configuration</h3>
                <pre>{JSON.stringify(r.policy, null, 2)}</pre>
                <h3>Policy history</h3>
                {d.policyHistory.length ? (
                  <ul className="list">
                    {d.policyHistory.map((entry: any, index: number) => (
                      <li key={index}>
                        {new Date(entry.created_at).toLocaleString()} ·{" "}
                        {entry.policy.trusted ? "Trusted" : "Untrusted"} ·{" "}
                        {entry.policy.enabled ? "CI enabled" : "CI disabled"} ·{" "}
                        {entry.policy.assignment ?? "global"}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">Policy changes will appear here.</p>
                )}
                <AuditFor target={String(r.id)} />
              </Disclosure>
            </>,
          ],
        ]}
      />
    </>
  );
}
export function RepositoryRouting({
  id,
  workflowId,
}: {
  id: string;
  workflowId?: string;
}) {
  const q = useQuery({
    queryKey: ["repository-routing", id],
    queryFn: () => request(`repositories/${id}/routing`),
    refetchInterval: 15000,
  });
  if (q.isLoading) return <Loading label="Loading runner routing" />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const data = q.data;
  const workflows = (data.report?.workflows ?? []).filter(
    (w: any) => !workflowId || String(w.id) === workflowId,
  );
  const override = workflowId
    ? (data.workflowOverrides[workflowId] ?? "default")
    : data.override;
  return (
    <section>
      <KeyValues
        entries={[
          ["Repository default", data.desired],
          ["Routing override", override],
          [
            "Last reconciliation",
            data.report?.checkedAt ? timeAgo(data.report.checkedAt) : "Pending",
          ],
        ]}
      />
      {data.installed && (
        <div className="actions">
          <Editor
            title="Runner routing"
            label="Change runner routing"
            initial={{ routing: override }}
            options={{
              routing: [
                { value: "default", label: "Inherit default" },
                { value: "self-hosted", label: "Self-hosted" },
                { value: "github-hosted", label: "GitHub-hosted" },
              ],
            }}
            submit={({ routing }) =>
              request(`repositories/${id}/routing`, "PATCH", {
                routing,
                ...(workflowId && { workflowId }),
              })
            }
          />
          <Confirm
            label="Reconcile routing"
            detail="Queue a fresh inspection of the workflow files and their supported routing variables."
            run={() =>
              request(`repositories/${id}/routing/reconcile`, "POST", {})
            }
          />
        </div>
      )}
      {data.report?.error && <p className="notice">{data.report.error}</p>}
      {data.report?.incomplete && (
        <p className="notice">
          Workflow coverage is incomplete. Shared variables cannot be safely
          reconciled.
        </p>
      )}
      {workflows.map((w: any) => (
        <article className="panel" key={w.id}>
          <h3>{w.name}</h3>
          <KeyValues
            entries={[
              ["Desired routing", w.desired],
              ["Effective policy", w.effective?.effectiveRunner],
              ["Observed routing", w.actual],
              ["Onboarding", <Badge key="state" value={w.status} />],
              ["Synchronization", w.synchronization],
            ]}
          />
          {w.effective?.effectiveRunner === "blocked" && (
            <p className="notice">{w.effective.reasons.join(" · ")}</p>
          )}
          {w.error && <p className="notice">{w.error}</p>}
          {w.inspection?.jobs.map((job: any) => (
            <p key={job.name}>
              <strong>{job.name}</strong> <code>{job.labels.join(", ")}</code>
            </p>
          ))}
          {w.inspection?.switches.map((candidate: any) => (
            <p key={candidate.variable}>
              <code>{candidate.variable}</code> · {candidate.labels.join(", ")}
              {" · "}
              {candidate.matchingProfiles?.length
                ? candidate.matchingProfiles
                    .map(
                      (profile: any) =>
                        `${profile.name} (${profile.architecture})`,
                    )
                    .join(", ")
                : "No matching approved profile"}
              {candidate.dispatchSelfHosted &&
                " · Manual dispatch uses self-hosted runners."}
            </p>
          ))}
          {w.migration?.length > 0 && w.status === "review-required" && (
            <details>
              <summary>Prepare a reviewed workflow change</summary>
              <p>
                Replace only the listed jobs’ runner selection in a branch and
                review the changes in a pull request.
              </p>
              {w.migration.map((change: any) => (
                <div key={change.job}>
                  <strong>{change.job}</strong>
                  <pre>{change.replacement}</pre>
                </div>
              ))}
              <button
                onClick={async () => {
                  const changes = w.migration
                    .map(
                      (change: any) => change.job + "\n" + change.replacement,
                    )
                    .join("\n\n");
                  await navigator.clipboard.writeText(
                    `Update ${w.path} for ${w.name} using the proposed runner selections below. Keep GitHub-hosted execution for untrusted events. Preserve the existing jobs, permissions, and security checks. Validate the workflow and open a pull request for review.\n\n${changes}`,
                  );
                  toast.success("Copied migration prompt");
                }}
              >
                Copy Codex migration prompt
              </button>
              {w.reviewUrl && (
                <a href={w.reviewUrl} target="_blank" rel="noreferrer">
                  Open workflow on GitHub
                </a>
              )}
            </details>
          )}
        </article>
      ))}
    </section>
  );
}

type TemplatePreview = {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  fingerprint: string;
};

function PolicyTemplate({ id }: { id: string }) {
  const [template, setTemplate] = useState("node");
  const [preview, setPreview] = useState<TemplatePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `repositories/${id}/policy-template`;
  const load = async () => {
    setBusy(true);
    try {
      setPreview(await request(`${path}/preview`, "POST", { template }));
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Template preview failed",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="panel">
      <summary>Repository policy templates</summary>
      <label>
        Template{" "}
        <select
          value={template}
          onChange={(e) => {
            setTemplate(e.target.value);
            setPreview(null);
          }}
          disabled={busy}
        >
          <option value="node">Standard Node.js</option>
          <option value="monorepo">Monorepo</option>
          <option value="playwright">Browser tests</option>
          <option value="light">Lightweight</option>
        </select>
      </label>
      <button onClick={() => void load()} disabled={busy}>
        Preview policy
      </button>
      {preview && (
        <>
          <KeyValues
            entries={Object.keys(preview.after)
              .filter(
                (key) =>
                  JSON.stringify(preview.before[key]) !==
                  JSON.stringify(preview.after[key]),
              )
              .map((key) => [
                key,
                `${preview.before[key] ?? "Default"} → ${preview.after[key]}`,
              ])}
          />
          <Confirm
            label="Apply reviewed policy"
            detail="Apply the displayed profile, scheduling, and routing preferences. Existing trust and enablement are preserved."
            run={async () => {
              await request(path, "POST", {
                template,
                fingerprint: preview.fingerprint,
              });
              setPreview(null);
            }}
          />
        </>
      )}
    </details>
  );
}

type MigrationPreview = {
  path: string;
  line: number;
  before: string;
  after: string;
  fingerprint: string;
};

function WorkflowMigration({
  id,
  workflowId,
  job,
  profile,
  catalogUpgrade,
}: {
  id: string;
  workflowId: number;
  job: string;
  profile?: string;
  catalogUpgrade?: true;
}) {
  const [preview, setPreview] = useState<MigrationPreview | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = { workflowId, job, profile, catalogUpgrade };
  const path = `repositories/${id}/workflow-migration`;
  const load = async () => {
    setBusy(true);
    setPreview(null);
    setDraft(null);
    try {
      setPreview(await request(`${path}/preview`, "POST", input));
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Migration preview failed",
      );
    } finally {
      setBusy(false);
    }
  };
  const diff = preview
    ? `--- a/${preview.path}\n+++ b/${preview.path}\n@@ -${preview.line},1 +${preview.line},1 @@\n-${preview.before}\n+${preview.after}\n`
    : "";
  return (
    <details>
      <summary>
        {catalogUpgrade
          ? "Review pinned revision upgrade"
          : "Reviewed runner migration"}
      </summary>
      <button disabled={busy} onClick={() => void load()}>
        Preview workflow change
      </button>
      {preview && (
        <>
          <pre>{diff}</pre>
          <button
            onClick={() =>
              void navigator.clipboard.writeText(diff).then(
                () => toast.success("Diff copied"),
                () => toast.error("Clipboard access unavailable"),
              )
            }
          >
            Copy diff
          </button>
          <Confirm
            label="Open draft migration PR"
            detail="Open a draft on a dedicated branch using the reviewed workflow change."
            run={async () => {
              const result = await request(`${path}/draft`, "POST", {
                ...input,
                confirmed: true,
                fingerprint: preview.fingerprint,
              });
              setDraft(result.url);
            }}
          />
        </>
      )}
      {draft && (
        <p>
          <a href={draft} target="_blank" rel="noreferrer">
            Open migration PR on GitHub
          </a>
        </p>
      )}
    </details>
  );
}

function Onboarding({ id }: { id: string }) {
  const [publicReview, setPublicReview] = useState<string>();
  const inspectPublic = publicReview === id;
  const q = useQuery({
    queryKey: ["onboarding", id, inspectPublic],
    queryFn: () =>
      request(
        `repositories/${id}/onboarding${inspectPublic ? "?publicActions=1" : ""}`,
      ),
    staleTime: 60000,
    ...(inspectPublic && {
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    }),
  });
  if (q.isLoading) return <Loading label="Inspecting workflows" />;
  if (q.error && !q.data)
    return <Failure error={q.error} retry={() => q.refetch()} />;
  const d = q.data;
  return (
    <section>
      <p>
        <Badge value={d.status} /> {d.notice}
      </p>
      {d.canUsePrivateTools && <PolicyTemplate id={id} />}
      {d.readiness && (
        <>
          <h3>Self-hosted readiness</h3>
          <ul className="list">
            {d.readiness.map((item: { label: string; ready: boolean }) => (
              <li key={item.label}>
                <Badge value={item.ready ? "ready" : "review required"} />{" "}
                {item.label}
              </li>
            ))}
          </ul>
        </>
      )}
      {d.stack && (
        <>
          <h3>Detected technology</h3>
          {!d.stack.complete && (
            <p className="muted">Repository file inspection was incomplete.</p>
          )}
          {!d.stack.evidence.length && (
            <p>No technology evidence was found in the inspected files.</p>
          )}
          <ul className="list">
            {d.stack.evidence.map(
              (item: {
                technology: string;
                source: string;
                confidence: string;
              }) => (
                <li key={item.technology}>
                  {item.technology} · {item.source} · {item.confidence}{" "}
                  confidence
                </li>
              ),
            )}
          </ul>
        </>
      )}
      {!!d.actionReport && (
        <details open={d.actionReport.publicInspectionRequested || undefined}>
          <summary>Action compatibility</summary>
          {d.actionReport.commit && (
            <p className="muted">
              Reviewed commit{" "}
              <code title={d.actionReport.commit}>
                {d.actionReport.commit.slice(0, 12)}
              </code>
            </p>
          )}
          {!d.actionReport.complete && (
            <p>Review remaining or inaccessible action references manually.</p>
          )}
          {d.actionReport.commit &&
            d.actionReport.canInspectPublicActions &&
            !d.actionReport.complete &&
            (d.actionReport.publicInspectionRequested ? (
              <button onClick={() => q.refetch()} disabled={q.isFetching}>
                {q.isFetching
                  ? "Inspecting actions…"
                  : "Recheck pinned public actions"}
              </button>
            ) : (
              <button onClick={() => setPublicReview(id)}>
                Inspect pinned public actions
              </button>
            ))}
          <ul className="list">
            {d.actionReport.findings.map(
              (finding: {
                workflow: string;
                job: string;
                reference: string;
                status:
                  "docker" | "manual-review" | "unavailable" | "inspected";
                runtime?: string;
                scope?: "public";
              }) => {
                const label = {
                  docker: "Docker required",
                  "manual-review": "Review required",
                  unavailable: "Manifest unavailable",
                  inspected: "Manifest inspected",
                }[finding.status];
                return (
                  <li
                    key={JSON.stringify([
                      finding.workflow,
                      finding.job,
                      finding.reference,
                    ])}
                  >
                    <Badge value={label} /> <code>{finding.reference}</code>
                    <div className="muted">
                      {finding.workflow} · {finding.job}
                      {finding.scope === "public" ? " · public action" : ""}
                      {finding.runtime ? " · " + finding.runtime : ""}
                    </div>
                  </li>
                );
              },
            )}
          </ul>
        </details>
      )}
      {!!d.dependencyReport?.dependencies.length && (
        <details>
          <summary>Reusable workflow dependencies</summary>
          {!d.dependencyReport.complete && (
            <p>
              Some references could not be inspected within the trust or scan
              limits.
            </p>
          )}
          <ul className="list">
            {d.dependencyReport.dependencies.map(
              (dependency: {
                owner: string;
                repo: string;
                path: string;
                ref: string;
                status: string;
                warnings?: string[];
              }) => {
                const reference = `${dependency.owner}/${dependency.repo}/${dependency.path}@${dependency.ref}`;
                return (
                  <li key={reference}>
                    <code>{reference}</code> <Badge value={dependency.status} />
                    {!!dependency.warnings?.length && (
                      <ul>
                        {dependency.warnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              },
            )}
          </ul>
        </details>
      )}
      {!!d.workflowCatalog?.length && (
        <details>
          <summary>Reviewed workflow catalog</summary>
          <p>
            Review inputs, secrets, job dependencies, and required checks before
            adopting a pinned workflow.
          </p>
          <ul className="list">
            {d.workflowCatalog.map((recipe: { reference: string }) => (
              <li key={recipe.reference}>
                <code>uses: {recipe.reference}</code>
              </li>
            ))}
          </ul>
          {d.adoption?.map(
            (proposal: {
              job: string;
              workflowId: number;
              before: string;
              after: string;
            }) => (
              <div key={`${proposal.workflowId}:${proposal.job}`}>
                <strong>{proposal.job}</strong>
                <pre>{`- uses: ${proposal.before}\n+ uses: ${proposal.after}`}</pre>
                <button
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(`uses: ${proposal.after}`)
                      .then(
                        () => toast.success("Pinned workflow copied"),
                        () => toast.error("Clipboard access unavailable"),
                      )
                  }
                >
                  Copy reviewed revision
                </button>
                {d.canUsePrivateTools && d.trusted && (
                  <WorkflowMigration
                    id={id}
                    workflowId={proposal.workflowId}
                    job={proposal.job}
                    catalogUpgrade
                  />
                )}
              </div>
            ),
          )}
        </details>
      )}
      <h3>Portable runner labels</h3>
      <pre>{d.snippet}</pre>
      <button
        onClick={() =>
          void navigator.clipboard
            ?.writeText(d.snippet)
            .then(() => toast.success("Snippet copied"))
        }
      >
        Copy snippet
      </button>
      {d.workflows.map((w: any) => (
        <article className="panel" key={w.path}>
          <h4>
            {w.workflow} <code>{w.path}</code>
          </h4>
          {w.error ? (
            <p className="notice">{w.error}</p>
          ) : (
            <>
              {w.editUrl && (
                <a href={w.editUrl} target="_blank" rel="noreferrer">
                  Edit on GitHub
                </a>
              )}
              <p className="muted">
                Triggers: {w.triggers.join(", ") || "none"}
              </p>
              {w.sourceDrift && (
                <p className="notice">
                  Workflow source changed since routing was last checked.
                </p>
              )}
              {w.reusableWorkflows?.length > 0 && (
                <ul className="list">
                  {w.reusableWorkflows.map(
                    (item: {
                      job: string;
                      reference: string;
                      revision: string | null;
                      pinned: boolean;
                    }) => (
                      <li key={item.job}>
                        {item.job} · <code>{item.reference}</code> ·{" "}
                        {item.pinned
                          ? "pinned commit"
                          : item.revision
                            ? "mutable reference"
                            : "local workflow"}
                      </li>
                    ),
                  )}
                </ul>
              )}
              {w.warnings.map((x: string) => (
                <p className="notice" key={x}>
                  {x}
                </p>
              ))}
              <ul className="list">
                {w.jobs.map((j: any) => (
                  <li key={j.name}>
                    <strong>{j.name}</strong> <Badge value={j.status} />{" "}
                    {j.line && <span className="muted">Line {j.line} · </span>}
                    <code>{JSON.stringify(j.labels)}</code>{" "}
                    <span className="muted">
                      {j.runner} · {j.architecture}
                    </span>
                    {j.features?.services && (
                      <p>
                        Review an isolated service setup or keep this job on
                        GitHub-hosted runners.
                      </p>
                    )}
                    {j.features?.imageBuild && (
                      <p>
                        Review the isolated BuildKit workflow and its dedicated
                        builder requirements.
                      </p>
                    )}
                    {j.profileName && (
                      <p>Profile to review · {j.profileName}</p>
                    )}
                    {d.canUsePrivateTools &&
                      d.trusted &&
                      w.state === "active" &&
                      j.migrationFallback &&
                      j.profiles?.length > 0 && (
                        <WorkflowMigration
                          id={id}
                          workflowId={w.workflowId}
                          job={j.name}
                          profile={j.profileName}
                        />
                      )}
                    {!!j.profiles?.length && (
                      <ul>
                        {j.profiles.map(
                          (p: {
                            name: string;
                            architecture: string;
                            cpu: number;
                            memoryMb: number;
                            workers: number;
                          }) => (
                            <li key={p.architecture}>
                              {p.architecture} · {p.cpu} CPU · {p.memoryMb} MiB
                              · {p.workers} verified worker
                              {p.workers === 1 ? "" : "s"}
                            </li>
                          ),
                        )}
                      </ul>
                    )}
                    {j.reasons.length > 0 && (
                      <ul>
                        {j.reasons.map((x: string) => (
                          <li key={x}>{x}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </article>
      ))}
    </section>
  );
}

function RepositoryCache({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ["repository-cache", id, page],
    queryFn: () => request(`repositories/${id}/cache?page=${page}`),
    staleTime: 60_000,
    retry: false,
  });
  if (q.isLoading) return <Loading />;
  if (q.isError) return <Failure error={q.error} retry={() => q.refetch()} />;
  return (
    <section className="panel">
      <h3>GitHub Actions cache</h3>
      <p>{q.data.total} entries · size and expiration are managed by GitHub.</p>
      <ul className="list">
        {q.data.entries.map((entry: any) => (
          <li key={entry.id}>
            <code>{entry.key}</code> ·{" "}
            {Math.round(entry.size_in_bytes / 1048576)} MiB · {entry.ref} · Last
            used {timeAgo(entry.last_accessed_at)}
          </li>
        ))}
      </ul>
      <div className="actions">
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>
          Previous
        </button>
        <button
          disabled={page === 20 || page * 25 >= q.data.total}
          onClick={() => setPage(page + 1)}
        >
          Next
        </button>
      </div>
    </section>
  );
}

function BuildCacheSettings({ id }: { id: string }) {
  const path = `repositories/${id}/build-cache`;
  const q = useQuery({
    queryKey: ["build-cache", id],
    queryFn: () => request(path),
  });
  const [message, setMessage] = useState("");
  if (q.isLoading) return <Loading />;
  if (q.isError) return <Failure error={q.error} retry={() => q.refetch()} />;
  const data = q.data;
  const policy = data.policy;
  const mb = (bytes: number | string) =>
    Math.round((Number(bytes) / 1048576) * 10) / 10;
  const evict = async (expiredOnly: boolean) => {
    const result = await request(`${path}/evict`, "POST", { expiredOnly });
    setMessage(
      `${result.removed} entries evicted. Active transfers were preserved.`,
    );
    await q.refetch();
  };
  return (
    <section className="panel">
      <h3>Turborepo remote cache</h3>
      {!data.configured ? (
        <p>Storage is disabled on the API.</p>
      ) : (
        <>
          <p>
            {policy?.enabled
              ? policy.writable
                ? "Reads and writes enabled"
                : "Read-only"
              : "Disabled for this repository"}
          </p>
          <p>
            {mb(data.usage.bytes)} MiB in {data.usage.objects} objects ·{" "}
            {data.leases.active} active transfers · {policy?.hits ?? 0} hits ·{" "}
            {policy?.misses ?? 0} misses
          </p>
          <p className="muted">
            Deployment quota {mb(data.globalQuotaBytes)} MiB · artifact limit{" "}
            {mb(data.maxArtifactBytes)} MiB
          </p>
          <div className="actions">
            <Editor
              title="Remote cache policy"
              label="Edit cache policy"
              initial={{
                enabled: policy?.enabled ?? false,
                writable: policy?.writable ?? false,
                quotaMb: policy
                  ? mb(policy.quota_bytes)
                  : Math.min(512, mb(data.globalQuotaBytes)),
                retentionDays: policy?.retention_days ?? 14,
              }}
              submit={async (values) => {
                await request(path, "PATCH", values);
                await q.refetch();
              }}
            />
            {policy && (
              <Confirm
                label="Evict expired cache"
                detail="Remove up to 32 expired entries from this repository. Active transfers remain leased."
                run={() => evict(true)}
              />
            )}
            {policy && (
              <Confirm
                danger
                label="Evict cache entries"
                detail="Remove up to 32 least-recently-used entries from this repository. Active transfers remain leased."
                run={() => evict(false)}
              />
            )}
          </div>
          {message && <p role="status">{message}</p>}
          {!!data.entries.length && (
            <ul className="list">
              {data.entries.map((entry: any) => (
                <li key={entry.key}>
                  <code>{entry.key}</code> · {mb(entry.size)} MiB · Used{" "}
                  {timeAgo(entry.accessed_at)}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
