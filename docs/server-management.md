# Server operations

Servers are created as standby, then heartbeat and capability data establish whether they are online and healthy. Stored administrative state is distinct from connection health; inspect heartbeat timestamps and `verified`, not only `state`. An old heartbeat is never eligible for provisioning.

Servers → Manage accepts CI-specific actions: `pause`, `resume`, `drain`, `maintenance`, `diagnostics`, `verify-images`, `reconcile`, `revoke`, `decommission`. Resume returns to standby; use switch to activate. Pause/drain/maintenance stop new provisioning command delivery and preserve running jobs. Diagnostics and image verification use the restricted broker, never shell execution. Decommission requires zero central reservations. Revoke blocks authentication but does not terminate existing workloads; decommission only after cleanup.

Edit server changes name and central resource bounds. The worker applies its independently reviewed YAML safety ceiling as well: central settings cannot grant access to an arbitrary image or exceed local resources. OS version, runtime versions, automatic host upgrade and remote image preloading remain outstanding. Use `journalctl -u self-hosted-ci-agent.service` on the host for service diagnostics; the dashboard shows structured agent events, not unrestricted host logs.
