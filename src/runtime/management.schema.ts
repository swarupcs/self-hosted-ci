import { z } from "zod";
import { configSchema } from "../config/config.schema.js";
export const managementDocument = z.strictObject({
  version: z.number().int().positive(),
  serverId: z.uuid(),
  architecture: z.enum(["amd64", "arm64"]),
  profiles: configSchema.shape.profiles,
  resources: configSchema.shape.resources,
  maximum: z.number().int().min(1).max(16),
});
export const policyEnvelope = z.strictObject({
  document: managementDocument,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
