import { readFileSync } from "node:fs";
import { architecture } from "../dist/hardware/hardware.service.js";
import {
  approvedRunnerImage,
  runnerDnsSchema,
  runnerIsolationArgs,
} from "../dist/runtime/runner-isolation.js";

try {
  const native = architecture();
  const image = JSON.parse(readFileSync(0, "utf8"));
  const dns = runnerDnsSchema.parse(JSON.parse(process.argv[2]));
  if (!approvedRunnerImage(image, native))
    throw new Error("Invalid probe image");
  const args = runnerIsolationArgs({
    architecture: native,
    cpu: 0.5,
    memoryMb: 256,
    pids: 64,
    workspaceMb: 2,
    dns,
  });
  process.stdout.write(args.join("\0") + "\0");
} catch {
  console.error(
    "The runtime probe requires a native non-root image without declared volumes and validated runner DNS.",
  );
  process.exitCode = 1;
}
