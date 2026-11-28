import { readFileSync, lstatSync } from "node:fs";
import { sign, createPublicKey } from "node:crypto";
import { managementDocument } from "@self-hosted-ci/engine/runtime/management.schema";
export function policySigningKey() {
  const path = process.env.POLICY_SIGNING_PRIVATE_KEY_PATH;
  if (!path)
    throw new Error(
      "Configure POLICY_SIGNING_PRIVATE_KEY_PATH to enable reviewed policy delivery",
    );
  const st = lstatSync(path);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    (process.platform === "linux" && (st.mode & 0o077) !== 0)
  )
    throw new Error("Policy signing key must be private and regular");
  return readFileSync(path, "utf8");
}
export function signPolicy(raw: unknown) {
  const document = managementDocument.parse(raw);
  return {
    document,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(document)),
      policySigningKey(),
    ).toString("base64"),
  };
}
export function policyPublicKey() {
  return createPublicKey(policySigningKey())
    .export({ type: "spki", format: "pem" })
    .toString();
}
