# CI setup and investigations

- [x] Add a live setup checklist.
- [x] Group waiting jobs for queue triage.
- [ ] Compare two workflow run attempts.
- [ ] Save runs to a personal list.
- [ ] Download incident timelines as Markdown.
- [ ] Validate the API, dashboard and hosted checks.

## Setup and queue

**Overview → Setup checklist** checks the schema, signed-in administrator, GitHub App permissions, worker verification, approved profile capacity, repository trust, scheduling placement and first successful managed job. It shows current readiness. A healthy worker with a compatible profile can still be busy.

**Scheduling → Job queue → Queue triage** shows counts and the five oldest jobs in each group. It covers current-attempt jobs from eligible private repositories targeting this installation and waiting for a reservation. Groups use the last scheduler decision, and newly queued jobs appear while waiting for their first decision.
