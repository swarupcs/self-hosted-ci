import { parseDocument } from "yaml";
import { z } from "zod";

const manifest = z.object({
  runs: z.object({
    using: z.enum([
      "composite",
      "docker",
      "node12",
      "node16",
      "node20",
      "node24",
    ]),
    steps: z
      .array(
        z.object({
          uses: z.string().min(1).max(255).optional(),
          if: z.unknown().optional(),
        }),
      )
      .max(250)
      .optional(),
  }),
});

/** Inspect static action metadata without running any step. */
export function inspectActionManifest(
  source: string,
  options: { unconditionalOnly?: boolean } = {},
) {
  if (Buffer.byteLength(source) > 256 * 1024)
    throw new Error("Action manifest is too large");
  const doc = parseDocument(source);
  if (doc.errors.length) throw doc.errors[0];
  const { runs } = manifest.parse(doc.toJS({ maxAliasCount: 50 }));
  if (runs.using === "composite" && !runs.steps?.length)
    throw new Error("Composite action requires steps");
  return {
    runtime: runs.using,
    references:
      runs.using === "composite"
        ? (runs.steps ?? []).flatMap(({ uses, if: condition }) =>
            uses && (!options.unconditionalOnly || condition === undefined)
              ? [uses]
              : [],
          )
        : [],
  };
}
