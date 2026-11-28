import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = {
  title: "Self-Hosted CI",
  description: "Private CI infrastructure control plane",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
