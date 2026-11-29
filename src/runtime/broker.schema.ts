import { z } from "zod";
import { policyEnvelope } from "./management.schema.js";
export const runnerName = z
  .string()
  .regex(/^personal-ci-[0-9]+-[a-z0-9-]{1,24}-(amd64|arm64)-[a-f0-9]{12}$/);
export const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("create"),
    name: runnerName,
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/),
    cpu: z.number().positive().max(64),
    memoryMb: z.number().int().min(512).max(131072),
    diskGb: z.number().int().min(1).max(100),
    low: z.boolean(),
  }),
  z.strictObject({
    op: z.literal("start"),
    name: runnerName,
    jit: z
      .string()
      .regex(/^[A-Za-z0-9+/=_-]+$/)
      .min(10)
      .max(65536),
  }),
  z.strictObject({
    op: z.literal("remove"),
    name: runnerName,
    stoppedOnly: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("doctor") }),
  z.strictObject({
    op: z.literal("resources"),
    names: z.array(runnerName).min(1).max(32),
    io: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal("status") }),
  z.strictObject({ op: z.literal("images"), refresh: z.boolean().optional() }),
  z.strictObject({ op: z.literal("policy") }),
  z.strictObject({ op: z.literal("apply-policy"), policy: policyEnvelope }),
  z.strictObject({
    op: z.literal("preload"),
    image: z.string().regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/),
  }),
  z.strictObject({
    op: z.literal("logs"),
    name: runnerName,
    tail: z.number().int().min(1).max(200),
  }),
]);
export type BrokerRequest = z.infer<typeof requestSchema>;
export interface ContainerInfo {
  name: string;
  id: string;
  running: boolean;
  exitCode: number;
  oom: boolean;
  created: number;
}
