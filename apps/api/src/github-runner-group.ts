import { z } from "zod";

const id = z.number().int().positive();
const slug = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const workflow = z
  .string()
  .max(255)
  .regex(/^\.github\/workflows\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.ya?ml$/);

export const expectedRunnerGroup = z.strictObject({
  organization: slug,
  repository: slug,
  repositoryId: id,
  groupId: id,
  workflow,
  commit,
});
export type ExpectedRunnerGroup = z.infer<typeof expectedRunnerGroup>;

export const runnerGroup = z.object({
  id,
  name: z.string().min(1).max(255),
  inherited: z.literal(false),
  default: z.literal(false),
  allows_public_repositories: z.literal(true),
  visibility: z.literal("selected"),
  restricted_to_workflows: z.literal(true),
  selected_workflows: z.tuple([z.string().max(512)]),
});

export function matchesRunnerGroup(
  expected: ExpectedRunnerGroup,
  response: unknown,
) {
  const group = runnerGroup.safeParse(response).data;
  if (!group || group.id !== expected.groupId) return;
  const [owner, repository, ...workflowPath] =
    group.selected_workflows[0].split("/");
  if (
    owner?.toLowerCase() === expected.organization.toLowerCase() &&
    repository?.toLowerCase() === expected.repository.toLowerCase() &&
    workflowPath.join("/") === expected.workflow + "@" + expected.commit
  )
    return group;
}
