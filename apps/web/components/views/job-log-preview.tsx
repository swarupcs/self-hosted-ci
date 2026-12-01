"use client";

import { useState } from "react";
import { request } from "../../lib/api";

type Preview = { attempt: number; text: string; capped: boolean };
const pageSize = 120;

export function JobLogPreview({
  jobId,
  attempt,
}: {
  jobId: string;
  attempt: number;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const needle = filter.trim().toLowerCase();
  const lines = preview?.text
    ? preview.text
        .split("\n")
        .map((text, index) => ({ text, number: index + 1 }))
        .filter(({ text }) => text.toLowerCase().includes(needle))
    : [];
  const start = page * pageSize;
  return (
    <section className="panel" aria-label="Job log preview">
      <h3>Job log preview</h3>
      <p className="muted">
        Load a sanitized preview of this completed private job. The full log is
        available through the download action.
      </p>
      {!preview && (
        <button
          type="button"
          disabled={pending}
          onClick={async () => {
            setPending(true);
            setError("");
            try {
              setPreview(
                await request<Preview>(`jobs/${jobId}/log-preview`, "POST", {
                  attempt,
                }),
              );
            } catch (problem) {
              setError(
                problem instanceof Error
                  ? problem.message
                  : "The job log is unavailable.",
              );
            } finally {
              setPending(false);
            }
          }}
        >
          {pending
            ? "Loading log…"
            : error
              ? "Retry log preview"
              : "Load log preview"}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {preview && (
        <>
          {preview.capped && (
            <p className="notice">
              The preview reached its size limit. Download the full log for the
              remaining output.
            </p>
          )}
          <label>
            Search log lines
            <input
              type="search"
              value={filter}
              maxLength={240}
              onChange={(event) => {
                setFilter(event.target.value);
                setPage(0);
              }}
            />
          </label>
          {lines.length ? (
            <>
              <p aria-live="polite">
                {start + 1}–{Math.min(start + pageSize, lines.length)} of{" "}
                {lines.length} {needle ? "matching " : ""}lines
              </p>
              <pre tabIndex={0} aria-label="Sanitized job output">
                {lines
                  .slice(start, start + pageSize)
                  .map(({ number, text }) => `${number}  ${text}`)
                  .join("\n")}
              </pre>
              <div className="actions">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage(page - 1)}
                >
                  Previous log page
                </button>
                <button
                  type="button"
                  disabled={start + pageSize >= lines.length}
                  onClick={() => setPage(page + 1)}
                >
                  Next log page
                </button>
              </div>
            </>
          ) : (
            <p>
              {needle
                ? "No matching log lines."
                : "There is no output in this preview."}
            </p>
          )}
        </>
      )}
    </section>
  );
}
