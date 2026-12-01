export const hostCertificateAlgorithm = "ssh-ed25519-cert-v01@openssh.com";

export function hasExactHostPrincipal(encoded: string, expected: string) {
  if (encoded.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    return false;
  const certificate = Buffer.from(encoded, "base64");
  let offset = 0;
  const uint32 = () => {
    const value = certificate.readUInt32BE(offset);
    offset += 4;
    return value;
  };
  const wireString = () => {
    const length = uint32();
    const end = offset + length;
    if (end > certificate.length) throw new RangeError("Truncated SSH string");
    const value = certificate.subarray(offset, end);
    offset = end;
    return value;
  };
  try {
    if (!wireString().equals(Buffer.from(hostCertificateAlgorithm)))
      return false;
    wireString(); // Nonce.
    if (wireString().length !== 32) return false;
    offset += 8; // Serial.
    if (uint32() !== 2) return false; // Host certificate.
    wireString(); // Key ID.
    const principals = wireString();
    const principal = Buffer.from(expected);
    // Require one literal principal. OpenSSH verifies the CA signature and validity.
    return (
      principals.length === 4 + principal.length &&
      principals.readUInt32BE(0) === principal.length &&
      principals.subarray(4).equals(principal)
    );
  } catch {
    return false;
  }
}
