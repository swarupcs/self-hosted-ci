import { dockerSocketIdentity } from "../dist/runtime/readiness.js";

try {
  console.log(dockerSocketIdentity(process.argv[2] ?? ""));
} catch {
  console.error("The expected rootless Docker Unix socket is unavailable.");
  process.exitCode = 1;
}
