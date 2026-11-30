"use client";

export { useSearchParams as useViewParams } from "next/navigation";

export function updateViewParams(
  values: Record<string, string | null>,
  replace = false,
) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  if (url.href === window.location.href) return;
  const path = url.pathname + url.search + url.hash;
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
}
