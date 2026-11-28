// Administrator pages are always rendered per request and never cached.
export const dynamic = "force-dynamic";
// The root layout renders the dashboard for every path; this route only makes the paths exist.
export default function Page() {
  return null;
}
