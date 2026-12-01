# CI owner alert triage

- [x] Add a filterable owner alert inbox.
- [x] Record incident acknowledgements and handoff notes.
- [x] Show failure and recovery delivery status.

Open **Incidents → Owner alerts** for the most recent failure group per workflow and branch. Filter by repository or status. The list includes eligible private repositories with an owner webhook configured in `CI_OWNER_ALERTS`.

Use **Acknowledge** to record that someone is following up and add an optional handoff note of up to 500 characters. Acknowledgements apply to the current failure occurrence and are visible to administrators. Removing one puts the incident back into **Needs acknowledgement**. Recovery retains the note while that occurrence is visible. A new failure after recovery starts with a fresh acknowledgement state. Both acknowledgement actions are audited. Failure and recovery notifications still follow their existing delivery schedule.

Expand **Webhook delivery** to see queued, retrying, delivered or exhausted events, recorded failed attempts, and when the next retry can run. A delivered status means the endpoint accepted the notification. Delivery details reflect the existing 30-day retention window.
