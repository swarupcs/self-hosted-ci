"use client";
import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import QRCode from "qrcode";
import { request } from "../../lib/api";
import { Badge, keepOpen, timeAgo } from "../ui";

/** Settings panel for authenticator-app codes and recovery codes. */
export function TwoStep() {
  const q = useQuery({
    queryKey: ["two-step"],
    queryFn: () => request("auth/two-step"),
  });
  const s = q.data;
  return (
    <article className="panel">
      <h2>Two-step sign-in</h2>
      {!s ? (
        <p className="muted">Loading…</p>
      ) : s.enabled ? (
        <>
          <p>
            <Badge value="enabled" /> Turned on {timeAgo(s.enabledAt)}. Signing
            in with your password also needs a code from your authenticator app.
          </p>
          <p className={s.recoveryCodesRemaining <= 2 ? "notice" : "muted"}>
            {s.recoveryCodesRemaining} of 10 recovery codes left.
            {s.recoveryCodesRemaining <= 2 &&
              " Create new ones before you run out."}
          </p>
          <div className="actions">
            <CodeAction
              label="New recovery codes"
              title="Create new recovery codes"
              detail="Your current recovery codes stop working. Enter a code from your authenticator app to continue."
              path="auth/two-step/recovery-codes"
            />
            <CodeAction
              label="Turn off"
              title="Turn off two-step sign-in"
              detail="Signing in will need only your password. Enter a code from your authenticator app or a recovery code."
              path="auth/two-step/disable"
              danger
            />
          </div>
        </>
      ) : (
        <>
          <p>
            <Badge value="off" tone="neutral" /> Protect sign-in with a code
            from an authenticator app such as Google Authenticator, Microsoft
            Authenticator, 1Password or Bitwarden.
          </p>
          <Setup />
        </>
      )}
      <p className="muted">
        Sign-in with GitHub relies on your GitHub account&apos;s own two-step
        settings.
      </p>
    </article>
  );
}

function Setup() {
  const [open, setOpen] = useState(false),
    [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null),
    [qr, setQr] = useState(""),
    [code, setCode] = useState(""),
    [codes, setCodes] = useState<string[] | null>(null),
    [busy, setBusy] = useState(false);
  const client = useQueryClient();
  useEffect(() => {
    if (!setup) return setQr("");
    // Rendered locally; the secret never leaves the browser for a QR service.
    void QRCode.toDataURL(setup.uri, { margin: 1, width: 200 }).then(setQr);
  }, [setup]);
  const start = async () => {
    setBusy(true);
    try {
      setSetup(await request("auth/two-step/setup", "POST", {}));
      setCode("");
      setCodes(null);
      setOpen(true);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) {
          setSetup(null);
          if (codes) void client.invalidateQueries({ queryKey: ["two-step"] });
        }
      }}
    >
      <button className="primary" onClick={start} disabled={busy}>
        Set up two-step sign-in
      </button>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          {codes ? (
            <>
              <Dialog.Title>Save your recovery codes</Dialog.Title>
              <Dialog.Description>
                Two-step sign-in is on. Each code signs you in once if you lose
                your authenticator. They are shown only now; store them in a
                password manager. Other browsers have been signed out.
              </Dialog.Description>
              <RecoveryCodes codes={codes} />
              <div className="actions">
                <Dialog.Close asChild>
                  <button className="primary">I saved them</button>
                </Dialog.Close>
              </div>
            </>
          ) : (
            <>
              <Dialog.Title>Set up two-step sign-in</Dialog.Title>
              <Dialog.Description>
                Scan the code with your authenticator app, then enter the
                6-digit code it shows.
              </Dialog.Description>
              {qr && (
                <img
                  className="qr"
                  src={qr}
                  width={200}
                  height={200}
                  alt="QR code for your authenticator app"
                />
              )}
              <p className="muted">Can&apos;t scan? Enter this key instead:</p>
              <code className="secret">
                {setup?.secret.match(/.{1,4}/g)?.join(" ")}
              </code>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  try {
                    const r = await request("auth/two-step/enable", "POST", {
                      code,
                    });
                    setCodes(r.recoveryCodes);
                  } catch (e) {
                    toast.error((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <label>
                  Code from your app
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    maxLength={8}
                    required
                  />
                </label>
                <div className="actions">
                  <Dialog.Close asChild>
                    <button type="button">Cancel</button>
                  </Dialog.Close>
                  <button className="primary" disabled={busy}>
                    Turn on
                  </button>
                </div>
              </form>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Asks for a current code, then runs an action that needs it. */
function CodeAction({
  label,
  title,
  detail,
  path,
  danger,
}: {
  label: string;
  title: string;
  detail: string;
  path: string;
  danger?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [code, setCode] = useState(""),
    [codes, setCodes] = useState<string[] | null>(null),
    [busy, setBusy] = useState(false);
  const client = useQueryClient();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        setCode("");
        if (!v) setCodes(null);
      }}
    >
      <Dialog.Trigger asChild>
        <button className={danger ? "danger" : undefined}>{label}</button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog" onInteractOutside={keepOpen}>
          <Dialog.Title>
            {codes ? "Save your recovery codes" : title}
          </Dialog.Title>
          <Dialog.Description>
            {codes
              ? "Your old recovery codes no longer work. These are shown only now."
              : detail}
          </Dialog.Description>
          {codes ? (
            <>
              <RecoveryCodes codes={codes} />
              <div className="actions">
                <Dialog.Close asChild>
                  <button className="primary">I saved them</button>
                </Dialog.Close>
              </div>
            </>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                try {
                  const r = await request(path, "POST", { code });
                  await client.invalidateQueries({ queryKey: ["two-step"] });
                  if (r?.recoveryCodes) setCodes(r.recoveryCodes);
                  else {
                    toast.success("Two-step sign-in turned off");
                    setOpen(false);
                  }
                } catch (e) {
                  toast.error((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Authentication code
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="one-time-code"
                  maxLength={32}
                  required
                />
              </label>
              <div className="actions">
                <Dialog.Close asChild>
                  <button type="button">Cancel</button>
                </Dialog.Close>
                <button
                  className={danger ? "danger primary" : "primary"}
                  disabled={busy}
                >
                  Confirm
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function RecoveryCodes({ codes }: { codes: string[] }) {
  return (
    <>
      <ol className="recovery-codes" aria-label="Recovery codes">
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ol>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard
            .writeText(codes.join("\n"))
            .then(() => toast.success("Copied"))
            .catch(() => toast.error("Copy failed; select the codes instead"))
        }
      >
        Copy codes
      </button>
    </>
  );
}
