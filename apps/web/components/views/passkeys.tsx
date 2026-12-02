"use client";

import { useQuery } from "@tanstack/react-query";
import { request } from "../../lib/api";
import { Confirm, Editor, Failure, timeAgo } from "../ui";

type Passkey = {
  id: string;
  name: string;
  createdAt: string;
  usedAt: string | null;
};

export function Passkeys() {
  const providers = useQuery({
    queryKey: ["providers"],
    queryFn: () => request<{ passkey?: boolean }>("auth/providers"),
  });
  const enabled = providers.data?.passkey === true;
  const keys = useQuery({
    queryKey: ["passkeys"],
    queryFn: () => request<{ items: Passkey[] }>("auth/passkeys"),
    enabled,
  });
  if (!enabled) return null;
  return (
    <article className="panel">
      <h2>Passkeys</h2>
      <p>Use an authenticator that verifies your identity to sign in.</p>
      <Editor
        title="Add a passkey"
        label="Add passkey"
        initial={{ name: "" }}
        description="Choose a label for this device. Your browser will ask you to verify your identity."
        submit={async ({ name }) => {
          if (!name.trim()) throw new Error("Enter a device label.");
          const { startRegistration } = await import("@simplewebauthn/browser");
          const optionsJSON = await request(
            "auth/passkeys/options",
            "POST",
            {},
          );
          const registration = await startRegistration({ optionsJSON });
          return request("auth/passkeys", "POST", { name, registration });
        }}
      />
      {keys.error && (
        <Failure error={keys.error} retry={() => keys.refetch()} />
      )}
      <ul className="list">
        {keys.data?.items.map((key) => (
          <li key={key.id}>
            <strong>{key.name}</strong>{" "}
            <span className="muted">
              Added {timeAgo(key.createdAt)} ·{" "}
              {key.usedAt ? `Used ${timeAgo(key.usedAt)}` : "Unused"}
            </span>{" "}
            <Confirm
              label={`Remove ${key.name}`}
              detail="This passkey will no longer sign in to Self-Hosted CI."
              run={() =>
                request(`auth/passkeys/${encodeURIComponent(key.id)}`, "DELETE")
              }
            />
          </li>
        ))}
      </ul>
    </article>
  );
}
