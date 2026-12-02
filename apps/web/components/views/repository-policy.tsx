"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RepositorySettings } from "@self-hosted-ci/shared/repository-settings";
import { request } from "../../lib/api";
import { Confirm, Editor, Failure, KeyValues, Loading } from "../ui";

const choices = (values: string[]) =>
  values.map((value) => ({ value, label: value.replaceAll("-", " ") }));
const settingsPath = "settings/repository-policy";
type Policy = {
  repositoryId: number;
  visibility: string;
  visibilityEligible: boolean;
  eligible: boolean;
  trusted: boolean;
  desiredRunner: string;
  effectiveRunner: string;
  decisionSource: string;
  preferenceSource: string;
  reasons: string[];
  override: string;
  publicTrust: {
    workflows: number[];
    branches: string[];
    approvedAt: string;
  } | null;
};
type Preview = {
  changedCount: number;
  summary: Record<string, number>;
  changes: { name: string; before: Policy; after: Policy }[];
};

export function RepositoryPolicySettings() {
  const client = useQueryClient();
  const [draft, setDraft] = useState<RepositorySettings>();
  const q = useQuery({
    queryKey: ["repository-policy-settings"],
    queryFn: () => request<{ settings: RepositorySettings }>(settingsPath),
  });
  const preview = useQuery({
    queryKey: ["repository-policy-preview", draft],
    queryFn: () => request<Preview>(settingsPath + "/preview", "POST", draft!),
    enabled: !!draft,
    retry: false,
  });
  return (
    <article className="panel">
      <h2>Repository eligibility and routing</h2>
      <p className="muted">
        Public self-hosted execution stays blocked while GitHub repository
        runners can accept jobs outside the approved workflow and branch.
        Eligibility, public trust, and runner preference can be reviewed
        independently.
      </p>
      {q.isLoading && <Loading />}
      {q.error && <Failure error={q.error} retry={() => q.refetch()} />}
      {q.data && (
        <>
          <KeyValues
            entries={[
              ["Visibility eligibility", q.data.settings.visibilityPolicy],
              ["Private runner default", q.data.settings.privateDefaultRunner],
              ["Public runner default", q.data.settings.publicDefaultRunner],
              [
                "Repository overrides",
                q.data.settings.allowRepositoryOverrides
                  ? "Allowed"
                  : "Disabled",
              ],
              [
                "Public execution policy",
                q.data.settings.allowPublicSelfHostedExecution
                  ? "Opted in · execution blocked"
                  : "Disabled",
              ],
              [
                "Automatic discovery",
                q.data.settings.automaticRepositoryDiscovery ? "On" : "Off",
              ],
              [
                "Automatic private repository enrollment",
                q.data.settings.automaticPrivateRepositoryEnrollment
                  ? "On"
                  : "Off",
              ],
              [
                "Automatic routing reconciliation",
                q.data.settings.automaticRoutingReconciliation ? "On" : "Off",
              ],
            ]}
          />
          <Editor
            title="Review repository policy"
            label="Edit repository policy"
            controlId="repository-access-policy"
            description="Stage visibility, runner preferences, and security settings for preview before applying them."
            fieldLabels={{
              automaticPrivateRepositoryEnrollment:
                "Automatically enroll eligible private repositories",
            }}
            initial={draft ?? q.data.settings}
            options={{
              visibilityPolicy: choices([
                "private-only",
                "public-only",
                "private-and-public",
                "selected-repositories",
              ]),
              privateDefaultRunner: choices(["self-hosted", "github-hosted"]),
              publicDefaultRunner: choices(["self-hosted", "github-hosted"]),
            }}
            submit={async (value) => setDraft(value)}
          />
        </>
      )}
      {draft && (
        <section>
          <h3>Policy preview</h3>
          {preview.isLoading && <Loading />}
          {preview.error && (
            <Failure error={preview.error} retry={() => preview.refetch()} />
          )}
          {preview.data && (
            <>
              <p>
                {preview.data.changedCount} repositories change. Review the
                first 50 changes below. Automatic enrollment is evaluated on the
                next GitHub sync.
              </p>
              <KeyValues
                entries={Object.entries(preview.data.summary).map(
                  ([key, count]) => [key.replace(":", " · "), count],
                )}
              />
              <ul className="list">
                {preview.data.changes.map(({ name, before, after }) => (
                  <li key={after.repositoryId}>
                    <strong>{name}</strong> {before.effectiveRunner} →{" "}
                    {after.effectiveRunner} ·{" "}
                    {after.reasons.join(" · ") || "Policy updated"}
                  </li>
                ))}
              </ul>
              <div className="actions">
                <Confirm
                  label="Apply repository policy"
                  detail="This reevaluates queued jobs and withdraws authorization where the new policy excludes a repository. Requires recent authentication."
                  run={async () => {
                    await request(settingsPath, "PATCH", draft);
                    setDraft(undefined);
                    await client.invalidateQueries();
                  }}
                />
                <button onClick={() => setDraft(undefined)}>
                  Discard preview
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </article>
  );
}

export function EffectiveRepositoryPolicy({ id }: { id: string }) {
  const path = `repositories/${id}`;
  const q = useQuery({
    queryKey: ["repository-effective-policy", id],
    queryFn: () => request<Policy>(path + "/effective-policy"),
    refetchInterval: 15000,
  });
  if (q.isLoading) return <Loading />;
  if (q.error) return <Failure error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <Loading />;
  const p = q.data;
  return (
    <section className="panel">
      <h3>Effective repository policy</h3>
      <KeyValues
        entries={[
          ["Visibility", p.visibility],
          [
            "Selected by visibility policy",
            p.visibilityEligible ? "Yes" : "No",
          ],
          ["Eligibility", p.eligible ? "Eligible for review" : "Excluded"],
          ["Trust", p.trusted ? "Approved" : "Review required"],
          ["Eligibility override", p.override],
          ["Preferred runner", p.desiredRunner],
          ["Runner preference source", p.preferenceSource],
          ["Effective runner", p.effectiveRunner],
          ["Decision source", p.decisionSource],
        ]}
      />
      {!!p.reasons.length && (
        <ul className="list">
          {p.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      <div className="actions">
        <Editor
          title="Repository eligibility"
          label="Change eligibility"
          description="An explicit denial always excludes this repository. Approval remains subject to global security settings."
          initial={{ override: p.override }}
          options={{ override: choices(["inherit", "allow", "deny"]) }}
          submit={(value) => request(path + "/eligibility", "PATCH", value)}
        />
        {p.visibility === "public" && (
          <Editor
            title="Review public repository trust"
            label="Review public trust"
            description="Enter comma-separated numeric workflow IDs and protected branch names. GitHub verifies them before recording approval. Public provisioning remains blocked."
            initial={{
              workflowIds: p.publicTrust?.workflows.join(", ") ?? "",
              protectedBranches: p.publicTrust?.branches.join(", ") ?? "",
            }}
            submit={({ workflowIds, protectedBranches }) =>
              request(path + "/public-trust/approve", "POST", {
                workflows: workflowIds
                  .split(",")
                  .map((s: string) => Number(s.trim())),
                branches: protectedBranches
                  .split(",")
                  .map((s: string) => s.trim()),
              })
            }
          />
        )}
        {p.publicTrust && (
          <Confirm
            label="Revoke public trust"
            detail="This removes the recorded approval."
            run={() => request(path + "/public-trust/revoke", "POST", {})}
          />
        )}
      </div>
      {p.publicTrust && (
        <p>
          Approved workflows {p.publicTrust.workflows.join(", ")} · Protected
          branches {p.publicTrust.branches.join(", ")}
        </p>
      )}
    </section>
  );
}
