"use client";

import { useState } from "react";
import { request } from "../../lib/api";

type Preview = { attempt: number; text: string; capped: boolean };
const pageSize = 120;

type ArchiveMatches = {
  attempt: number;
  matches: { line: number; text: string }[];
  capped: boolean;
  nextAfterLine: number | null;
};

function ArchiveSearch({ jobId, attempt }: { jobId: string; attempt: number }) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [offsets, setOffsets] = useState([0]);
  const [result, setResult] = useState<ArchiveMatches | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function search(query: string, pages: number[]) {
    setPending(true);
    setError("");
    setResult(null);
    try {
      const response = await request<ArchiveMatches>(
        `jobs/${jobId}/log-search`,
        "POST",
        {
          attempt,
          query,
          afterLine: pages.at(-1),
        },
      );
      setTerm(query);
      setOffsets(pages);
      setResult(response);
    } catch (problem) {
      setError(
        problem instanceof Error
          ? problem.message
          : "The archived log is unavailable.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <details>
      <summary>Search archived log</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && query.trim().length >= 2)
            void search(query.trim(), [0]);
        }}
      >
        <label>
          Search text in archive
          <input
            type="search"
            minLength={2}
            maxLength={120}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            required
          />
        </label>
        <button type="submit" disabled={pending || query.trim().length < 2}>
          {pending ? "Searching archive…" : "Search archive"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <p aria-live="polite">
            {result.matches.length
              ? `${result.matches.length} matching lines on this page.`
              : "No matching lines in the scanned archive."}
            {result.capped && " The archive reached the search limit."}
          </p>
          {!!result.matches.length && (
            <pre tabIndex={0} aria-label="Archived log matches">
              {result.matches
                .map(({ line, text }) => `${line}  ${text}`)
                .join("\n")}
            </pre>
          )}
          <div className="actions">
            <button
              type="button"
              disabled={offsets.length < 2}
              onClick={() => void search(term, offsets.slice(0, -1))}
            >
              Previous archive results
            </button>
            <button
              type="button"
              disabled={result.nextAfterLine === null}
              onClick={() => {
                if (result.nextAfterLine !== null)
                  void search(term, [...offsets, result.nextAfterLine]);
              }}
            >
              Next archive results
            </button>
            <button
              type="button"
              onClick={() => {
                setResult(null);
                setTerm("");
                setQuery("");
                setOffsets([0]);
              }}
            >
              Clear archive results
            </button>
          </div>
        </>
      )}
    </details>
  );
}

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
            <>
              <p className="notice">
                The preview reached its size limit. Search more of the archive
                below.
              </p>
              <ArchiveSearch jobId={jobId} attempt={attempt} />
            </>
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
