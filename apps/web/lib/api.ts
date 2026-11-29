"use client";
export const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
let csrf = "";
export function setCsrf(value: string) {
  csrf = value;
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
type Reauth = () => Promise<boolean>;
let reauthenticate: Reauth | null = null;
/** Registers the dialog that confirms identity when the API requires recent authentication. */
export function onReauthenticate(handler: Reauth | null) {
  reauthenticate = handler;
}
export async function request<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  retried = false,
): Promise<T> {
  const r = await fetch(api + "/api/v1/" + path, {
    method,
    credentials: "include",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (
    r.status === 401 &&
    !path.startsWith("auth/") &&
    path !== "operator/session"
  ) {
    window.dispatchEvent(new Event("ci-session-expired"));
    throw new ApiError(401, "Please sign in");
  }
  if (!r.ok) {
    const e = (await r
      .json()
      .catch(() => ({ error: "Request failed" }))) as Record<string, unknown>;
    if (
      r.status === 403 &&
      e.reauthenticate &&
      reauthenticate &&
      !retried &&
      (await reauthenticate())
    )
      return request<T>(path, method, body, true);
    const issues = Array.isArray(e.issues)
      ? (e.issues as { path: string; message: string }[])
      : [];
    const detail = issues.length
      ? ": " + issues.map((i) => `${i.path || "value"} ${i.message}`).join("; ")
      : "";
    throw new ApiError(
      r.status,
      String(e.error ?? "Request failed") + detail,
      e,
    );
  }
  return (r.status === 204 ? null : await r.json()) as T;
}
/** Opens a short-lived signed download URL returned by the API without exposing credentials. */
export async function download(path: string) {
  const { url } = await request<{ url: string }>(path, "POST", {});
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("Unexpected download location");
  window.open(u.href, "_blank", "noopener,noreferrer");
}
