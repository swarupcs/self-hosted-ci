# CI owner alert handoffs

- [x] Filter active owner alerts by age.
- [x] View activity for an owner alert occurrence.
- [x] Download a Markdown handoff.

Open **Incidents → Owner alerts** and use **Open for** to find incidents that have been active for at least one hour or one day. Age is measured from the first recorded failure in the occurrence. Use the age filter alongside repository and acknowledgement filters.

Expand **Incident activity** to see the first failure, retained acknowledgement changes, recovery, and recorded webhook outcomes. Failed notifications show their aggregate attempts and the latest recorded attempt time. Older data without an event timestamp shows **Time unavailable**. Recovery uses the first successful run that closed the occurrence, even if later successful runs update the latest-run link.

Select **Download handoff** to save the same activity as Markdown, along with the repository, branch, workflow, team, and current handoff note. The export uses the administrator session and the same private-repository rules as the inbox. It covers the current occurrence for that workflow and branch, with the latest 100 retained acknowledgement changes.
