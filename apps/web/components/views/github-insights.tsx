"use client";

import Link from "next/link";
import { useState } from "react";
import { api, request } from "../../lib/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Badge,
  Confirm,
  Editor,
  Empty,
  Failure,
  Loading,
  duration,
} from "../ui";

type PreflightReport = {
  pull: number;
  head: string;
  branch: string;
  checkedAt: string;
  incomplete: boolean;
  files: {
    path: string;
    findings: { job?: string; line?: number; message: string }[];
  }[];
};

export function WorkflowPreflight({ id }: { id: string }) {
  const path = `repositories/${id}/preflight`;
  const query = useQuery({
    queryKey: ["workflow-preflight", id],
    queryFn: () =>
      request<{ reports: PreflightReport[]; configured: boolean }>(path),
    refetchInterval: 30_000,
  });
  return (
    <section className="panel">
      <div className="section-intro">
        <div>
          <h3>Workflow preflight</h3>
          <p>
            Check changed workflow files for runner, image, and routing issues.
          </p>
        </div>
        {query.data?.configured && (
          <Editor
            title="Check a pull request"
            label="Check pull request"
            submitLabel="Check workflows"
            primary
            initial={{ pull: null }}
            numberFields={["pull"]}
            fieldLabels={{ pull: "Pull request number" }}
            description="Checks use the pull request’s pinned commit and your current runner inventory."
            submit={({ pull }) => request(path, "POST", { pull })}
          />
        )}
      </div>
      {query.isLoading && <Loading label="Loading preflight reports" />}
      {query.error && <Failure error={query.error} />}
      {query.data?.reports.length === 0 && (
        <p className="muted">
          {query.data.configured
            ? "Check a pull request to see its report."
            : "Connect the GitHub App to inspect pull requests."}
        </p>
      )}
      <ul className="list">
        {query.data?.reports.map((report) => (
          <li key={report.pull}>
            <details>
              <summary>
                PR #{report.pull} · {report.files.length} workflow files ·{" "}
                <code>{report.head.slice(0, 12)}</code>{" "}
                {report.incomplete && (
                  <Badge value="Partial report" tone="pending" />
                )}
              </summary>
              <p className="muted">
                Target branch {report.branch} ·{" "}
                {new Date(report.checkedAt).toLocaleString()}
              </p>
              {report.files.length === 0 && (
                <p>
                  No changed workflow files were found in the inspected files.
                </p>
              )}
              {report.files.map((file) => (
                <div key={file.path}>
                  <strong>{file.path}</strong>
                  {file.findings.length ? (
                    <ul className="list">
                      {file.findings.map((finding, index) => (
                        <li key={index}>
                          {finding.job && <strong>{finding.job} · </strong>}
                          {finding.line && <span>Line {finding.line} · </span>}
                          {finding.message}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>No known compatibility issues found.</p>
                  )}
                </div>
              ))}
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Timing = {
  build: number | null;
  queue: number | null;
  cache: {
    rate: number | null;
    sampled: number;
    jobs: number;
    truncated: number;
  };
};
type Regression = {
  attempt: number;
  current: Timing;
  baseline: Timing;
  mainRuns: number;
  baselineRuns: string[];
  capped: boolean;
  steps: {
    job: string;
    step: string;
    seconds: number;
    baseline: number;
    delta: number;
    samples: number;
  }[];
  canCollect: boolean;
};

export function RegressionReport({ id }: { id: string }) {
  const path = `runs/${id}/regression`;
  const query = useQuery({
    queryKey: ["ci-regression", id],
    queryFn: () => request<Regression>(path),
  });
  if (query.isLoading) return <Loading label="Loading CI regression report" />;
  if (query.error)
    return <Failure error={query.error} retry={() => query.refetch()} />;
  const data = query.data;
  if (!data) return null;
  const cache = ({ rate, sampled, jobs, truncated }: Timing["cache"]) =>
    `${rate === null ? "Unavailable" : new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(rate)} · ${sampled}/${jobs} jobs sampled${truncated ? " · some logs truncated" : ""}`;
  return (
    <section className="panel">
      <div className="section-intro">
        <div>
          <h3>CI regression report</h3>
          <p>
            Attempt {data.attempt} compared with {data.mainRuns} recent
            successful runs of this workflow on <code>main</code>.
          </p>
        </div>
        {data.canCollect && (
          <Confirm
            label="Collect cache outcomes"
            detail="Scan a bounded sample of completed job logs for GitHub Actions cache hits and misses."
            run={() => request(path + "/cache", "POST", {})}
          />
        )}
      </div>
      {!data.mainRuns && (
        <p>
          No comparable successful runs on <code>main</code> were found.
        </p>
      )}
      {data.capped && (
        <p className="muted">
          This report uses up to 100 completed jobs per run.
        </p>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Measure</th>
              <th>This run</th>
              <th>Main baseline</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Build wall time</th>
              <td>{duration(data.current.build)}</td>
              <td>{duration(data.baseline.build)}</td>
            </tr>
            <tr>
              <th scope="row">Median queue wait</th>
              <td>{duration(data.current.queue)}</td>
              <td>{duration(data.baseline.queue)}</td>
            </tr>
            <tr>
              <th scope="row">Log-reported cache hit rate</th>
              <td>{cache(data.current.cache)}</td>
              <td>{cache(data.baseline.cache)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {!!data.steps.length && (
        <>
          <h3>Steps that took longer</h3>
          <ul className="list">
            {data.steps.map((row, index) => (
              <li key={index}>
                <strong>
                  {row.job} · {row.step}
                </strong>{" "}
                {duration(row.seconds)} vs {duration(row.baseline)} ·{" "}
                {row.samples} baseline samples
              </li>
            ))}
          </ul>
        </>
      )}
      {!!data.baselineRuns.length && (
        <details>
          <summary>Baseline runs</summary>
          <ul className="list">
            {data.baselineRuns.map((id) => (
              <li key={id}>
                <Link href={`/runs/${id}`}>Workflow run #{id}</Link>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

type Incident = {
  job: { id: string; repo: string; name: string | null; attempt: number };
  from: string;
  to: string;
  capped: boolean;
  events: {
    at: string;
    source: string;
    event: string;
    record: string | null;
  }[];
};
export function IncidentTimeline({ id }: { id: string }) {
  const report = useMutation({
    mutationFn: async () => {
      const response = await fetch(
        `${api}/api/v1/incidents/${encodeURIComponent(id)}/report.md`,
        { credentials: "include", cache: "no-store" },
      );
      if (!response.ok) throw new Error("Incident report download failed");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `ci-incident-${id}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onError: (error) => toast.error(error.message),
  });
  const query = useQuery({
    queryKey: ["incident", id],
    queryFn: () => request<Incident>(`incidents/${id}`),
  });
  if (query.isLoading) return <Loading />;
  if (query.error)
    return <Failure error={query.error} retry={() => query.refetch()} />;
  if (!query.data) return null;
  const { job, events, from, to, capped } = query.data;
  const target = (source: string, record: string) => {
    const base = (
      { job: "jobs", runner: "runners", worker: "servers" } as Record<
        string,
        string
      >
    )[source];
    return base ? `/${base}/${encodeURIComponent(record)}` : undefined;
  };
  return (
    <section className="panel">
      <h3>
        {job.repo} · {job.name ?? job.id}
      </h3>
      <p>
        <Link href={`/jobs/${job.id}`}>View job</Link> · Attempt {job.attempt}{" "}
        <button
          type="button"
          disabled={report.isPending}
          onClick={() => report.mutate()}
        >
          Download incident report
        </button>
      </p>
      <p className="muted">
        {new Date(from).toLocaleString()} to {new Date(to).toLocaleString()}.
        Events are related by job, runner, worker, or repository and time.
      </p>
      {capped && (
        <p className="muted">Showing the latest 250 related events.</p>
      )}
      {events.length ? (
        <ol className="list">
          {events.map((event, index) => {
            const href = event.record && target(event.source, event.record);
            return (
              <li key={index}>
                <time dateTime={event.at}>
                  {new Date(event.at).toLocaleString()}
                </time>{" "}
                <Badge value={event.source} />{" "}
                {event.event.replace(/[._]/g, " ")}{" "}
                {href && <Link href={href}>View {event.source}</Link>}
              </li>
            );
          })}
        </ol>
      ) : (
        <Empty title="No related events">
          Events appear as GitHub and the workers report them.
        </Empty>
      )}
    </section>
  );
}

export function Incidents() {
  const query = useQuery({
    queryKey: ["incident-jobs"],
    queryFn: () =>
      request<{
        jobs: {
          id: string;
          repo: string;
          name: string | null;
          conclusion: string;
        }[];
      }>("incidents"),
  });
  if (query.isLoading) return <Loading />;
  if (query.error)
    return <Failure error={query.error} retry={() => query.refetch()} />;
  return (
    <section className="panel">
      <h3>Recent job failures</h3>
      {query.data?.jobs.length ? (
        <ul className="list">
          {query.data.jobs.map((job) => (
            <li key={job.id}>
              <Link href={`/incidents/${job.id}`}>
                {job.repo} · {job.name ?? job.id}
              </Link>{" "}
              <Badge value={job.conclusion} />
            </li>
          ))}
        </ul>
      ) : (
        <Empty title="No recent failed jobs" />
      )}
    </section>
  );
}

type ReleaseVerificationData = {
  publisherEnabled?: boolean;
  finalizeEnabled?: boolean;
  registryEnabled?: boolean;
  configured: boolean;
  attempt: number;
  candidate: boolean;
  artifacts: {
    id: string;
    name: string;
    digest: string | null;
    expired: boolean;
    statement: string | null;
    registryReference?: string;
    proof: {
      keyId: string;
      usable: boolean;
      verifiedAt: string;
      promotedAt?: string;
    } | null;
  }[];
};

type ReleaseReview = {
  releaseId: number;
  tag: string;
  source: string;
  name: string;
  notes: string;
  prerelease: boolean;
  fingerprint: string;
  assets: { id: number; name: string; digest: string }[];
};

function FinalizeRelease({ path, attempt }: { path: string; attempt: number }) {
  const [review, setReview] = useState<ReleaseReview>();
  const [published, setPublished] = useState<string>();
  return (
    <section className="panel">
      <h4>Publish GitHub release</h4>
      <Editor
        title="Review draft release"
        label="Review draft release"
        submitLabel="Load release for review"
        description="Enter the numeric ID of an existing GitHub draft release pinned to this workflow’s commit."
        initial={{ releaseId: "" }}
        submit={async ({ releaseId }) => {
          if (!/^[1-9]\d*$/.test(String(releaseId)))
            throw new Error("Enter a numeric release ID.");
          setReview(
            await request<ReleaseReview>(path + "/finalize/preview", "POST", {
              releaseId: Number(releaseId),
              attempt,
            }),
          );
          setPublished(undefined);
        }}
      />
      {published && <p role="status">Published {published} on GitHub.</p>}
      {review && (
        <div>
          <h5>
            {review.name || review.tag} · {review.tag}
          </h5>
          <p>
            {review.prerelease ? "Pre-release" : "Release"} ·{" "}
            <code>{review.source}</code>
          </p>
          {review.notes && (
            <details>
              <summary>Release notes</summary>
              <pre>{review.notes}</pre>
            </details>
          )}
          <ul className="list">
            {review.assets.map((asset) => (
              <li key={asset.id}>
                {asset.name} <code>{asset.digest}</code>
              </li>
            ))}
          </ul>
          <Confirm
            label="Publish reviewed release"
            danger
            confirmText={review.tag}
            detail="This publishes the release on GitHub with the reviewed assets and may notify subscribers."
            run={async () => {
              const result = await request<{ tag: string }>(
                path + "/finalize",
                "POST",
                {
                  attempt,
                  releaseId: review.releaseId,
                  confirmation: review.tag,
                  fingerprint: review.fingerprint,
                },
              );
              setPublished(result.tag);
              setReview(undefined);
            }}
          />
        </div>
      )}
    </section>
  );
}

function PublishRegistryArtifact({
  path,
  attempt,
}: {
  path: string;
  attempt: number;
}) {
  return (
    <Confirm
      label="Publish to OCI registry"
      detail="Publish this verified archive by digest to the configured private registry."
      run={() => request(path, "POST", { attempt })}
    />
  );
}

export function ReleaseVerification({ id }: { id: string }) {
  const path = `runs/${id}/release-verification`;
  const query = useQuery({
    queryKey: ["release-verification", id],
    queryFn: () => request<ReleaseVerificationData>(path),
  });
  if (query.isLoading) return <Loading />;
  if (query.error)
    return <Failure error={query.error} retry={() => query.refetch()} />;
  const data = query.data;
  if (!data) return null;
  return (
    <section className="panel">
      <h3>Verified release artifacts</h3>
      <p>
        Verify the signature, source commit, and downloaded archive before
        recording a promotion.
      </p>
      {!data.configured && (
        <p className="muted">
          Configure a trusted release attestation key and connect the GitHub App
          to verify archives.
        </p>
      )}
      {!data.candidate && (
        <p className="muted">
          Choose a successful default-branch run and collect its build
          provenance from a completed job.
        </p>
      )}
      {!data.artifacts.length && (
        <Empty title="No recorded artifacts">
          Collect build provenance to load available GitHub artifacts.
        </Empty>
      )}
      <ul className="list">
        {data.artifacts.map((artifact) => (
          <li key={artifact.id}>
            <strong>{artifact.name}</strong>{" "}
            <Badge
              value={
                artifact.proof?.promotedAt
                  ? "Promotion recorded"
                  : artifact.proof
                    ? artifact.proof.usable
                      ? "Verified"
                      : "Verification needs refresh"
                    : artifact.expired
                      ? "Expired"
                      : "Awaiting verification"
              }
            />
            {artifact.digest && (
              <p>
                <code>{artifact.digest}</code>
              </p>
            )}
            {artifact.registryReference && (
              <p>
                OCI artifact <code>{artifact.registryReference}</code>
              </p>
            )}
            {artifact.proof && (
              <p className="muted">
                Verified {new Date(artifact.proof.verifiedAt).toLocaleString()}{" "}
                · key {artifact.proof.keyId.slice(0, 12)}
              </p>
            )}
            {artifact.statement && (
              <details>
                <summary>Statement to sign</summary>
                <pre>{artifact.statement}</pre>
              </details>
            )}
            {data.configured && artifact.statement && (
              <div className="actions">
                <Editor
                  title="Verify release archive"
                  label={artifact.proof ? "Verify again" : "Verify archive"}
                  initial={{ signature: "" }}
                  fieldLabels={{ signature: "Base64url Ed25519 signature" }}
                  submitLabel="Verify signature and archive"
                  description="Sign the exact statement above with the trusted key. Enter its unpadded base64url signature."
                  submit={({ signature }) =>
                    request(path, "POST", {
                      artifact: artifact.id,
                      attempt: data.attempt,
                      signature: signature.trim(),
                    })
                  }
                />
                {data.registryEnabled &&
                  artifact.proof?.usable &&
                  artifact.proof.promotedAt && (
                    <PublishRegistryArtifact
                      key={data.attempt}
                      path={`${path}/${artifact.id}/publish-registry`}
                      attempt={data.attempt}
                    />
                  )}
                {data.publisherEnabled &&
                  artifact.proof?.usable &&
                  artifact.proof.promotedAt && (
                    <Editor
                      title="Upload verified artifact"
                      label="Upload to draft release"
                      description="Enter the numeric ID of an existing GitHub draft release with a version tag pinned to this commit."
                      initial={{ releaseId: "" }}
                      submit={({ releaseId }) => {
                        if (!/^[1-9]\d*$/.test(String(releaseId)))
                          throw new Error("Enter a numeric release ID.");
                        return request(
                          `${path}/${artifact.id}/publish`,
                          "POST",
                          {
                            releaseId: Number(releaseId),
                            attempt: data.attempt,
                          },
                        );
                      }}
                    />
                  )}
                {artifact.proof?.usable && !artifact.proof.promotedAt && (
                  <Confirm
                    label="Record promotion"
                    primary
                    detail="Record the verified artifact as promoted for this exact workflow attempt."
                    run={() =>
                      request(`${path}/${artifact.id}/promote`, "POST", {
                        attempt: data.attempt,
                      })
                    }
                  />
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {data.finalizeEnabled && data.configured && data.candidate && (
        <FinalizeRelease
          key={data.attempt}
          path={path}
          attempt={data.attempt}
        />
      )}
    </section>
  );
}
