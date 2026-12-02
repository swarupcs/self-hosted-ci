# CI setup and investigations

- [x] Add a live setup checklist.
- [x] Group waiting jobs for queue triage.
- [x] Compare two workflow run attempts.
- [x] Save runs to a personal list.
- [x] Download incident timelines as Markdown.

## Setup and queue

**Overview → Setup checklist** checks the schema, signed-in administrator, GitHub App permissions, worker verification, approved profile capacity, repository trust, scheduling placement and first successful managed job. It shows current readiness. A healthy worker with a compatible profile can still be busy.

**Scheduling → Job queue → Queue triage** shows counts and the five oldest jobs in each group. It covers current-attempt jobs from eligible private repositories targeting this installation and waiting for a reservation. Groups use the last scheduler decision, and newly queued jobs appear while waiting for their first decision.

## Compare and save workflow runs

Apply database migration `0010_saved_runs` using the normal deployment process before starting this API release.

Open **Compare runs** on a same-repository private workflow run. Pick the attempt and a baseline from the latest 60 synchronized attempts of that workflow, with the selected run's attempts listed first. The report pairs unique job names and shows changed outcomes, queue and execution time differences, and added or removed jobs. Duplicate job names are marked as ambiguous. The comparison supports up to 500 synchronized jobs per attempt. Timing deltas use recorded GitHub timestamps where available.

Select **Save run** to add a private same-repository run to your personal list on **Workflow runs**. The list follows your administrator account and supports 100 saved runs. It shows current run status. Saved runs whose repositories become ineligible are hidden and can be pruned the next time you save a run.

## Share an incident timeline

Open a job’s **Incident timeline** and select **Download incident report**. The Markdown file includes the job attempt, UTC time window, and the same correlated events shown on the dashboard. It omits raw logs, event payloads, audit actors and internal resource IDs. It is generated on demand for a signed-in administrator from an eligible private repository.
