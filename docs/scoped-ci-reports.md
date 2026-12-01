# Scoped CI reports

- [x] Filter CI reports by repository.
- [x] Preserve report filters in shareable links.
- [x] Download workflow trends as CSV.

Open **Analytics → CI health** and select an eligible private repository. Trends, flaky tests, runner costs, and the weekly Markdown summary use that repository. The dashboard shows a 7- or 30-day window. The weekly summary always uses seven days.

Use **Copy report link** to share a view with another administrator. The link carries the repository ID and time-window setting. Runner pricing inputs stay in the current browser view.

Use **Download workflow CSV** to export the workflow rows for the displayed repository and window. It includes UTC period bounds, run counts, successes, median job spans, median queue times, and a flag for capped results. Missing timings are empty cells. Text that could be interpreted as a spreadsheet formula is prefixed with an apostrophe.
