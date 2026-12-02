# CI health reports

- [x] Show flaky tests confirmed by a retry.
- [x] Compare workflow health with the previous period.
- [x] Estimate runner cost from measured job time and entered rates.
- [x] Download a weekly CI summary.

## Workflow and test health

Open **Analytics → CI health** and choose a 7- or 30-day window. Workflow trends compare it with the preceding equal-length window. The report counts completed default-branch pushes to eligible private repositories. It uses run creation time to assign runs to a window, the first recorded job start through the last completion for each run's job span, and the median per-run job queue time where available.

Flaky-test evidence requires JUnit observations for completed attempts of the same private workflow run and report source. Test identity uses the original JUnit class and test name. Failures take precedence when observations disagree in an attempt. The report shows a later passing attempt and counts each affected run once within the selected period. When the report limit is reached, partially sampled runs are excluded. Instrument your workflows with the existing JUnit observation action to collect the evidence.

## Cost comparison and weekly summary

The cost panel uses completed jobs with a confirmed match between the observed GitHub runner ID and a managed runner. It displays measured job time by architecture and counts jobs whose duration is missing when their completion window is known. Enter a self-hosted hourly rate and a GitHub-hosted per-minute rate in the same currency. The rates stay on the open page. The estimates use measured job time and exclude idle worker costs and provider billing adjustments.

**Download weekly summary** exports the most recent seven days plus the preceding comparison period in Markdown. It includes workflow trends and retry evidence using the same private-repository restrictions and query limits as the dashboard.
