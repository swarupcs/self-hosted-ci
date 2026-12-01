import {
  hasExactHostPrincipal,
  hostCertificateAlgorithm,
} from "./ssh-host-certificate.js";

const [principal, caType, ca, reason, keyType, key] = process.argv.slice(2);
if (
  reason === "HOSTNAME" &&
  keyType === hostCertificateAlgorithm &&
  principal &&
  /^ci-linode-[a-f0-9-]+-[0-9]+$/.test(principal) &&
  caType === "ssh-ed25519" &&
  ca &&
  /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(ca) &&
  key &&
  hasExactHostPrincipal(key, principal)
) {
  process.stdout.write(`@cert-authority ${principal} ${caType} ${ca}\n`);
}
