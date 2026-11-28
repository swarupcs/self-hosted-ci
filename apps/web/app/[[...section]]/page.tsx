import { Dashboard } from "../../components/dashboard";
// Administrator pages are always rendered per request and never cached.
export const dynamic = "force-dynamic";
export default async function Page({
  params,
}: {
  params: Promise<{ section?: string[] }>;
}) {
  const { section } = await params;
  return <Dashboard section={section?.[0] ?? "overview"} id={section?.[1]} />;
}
