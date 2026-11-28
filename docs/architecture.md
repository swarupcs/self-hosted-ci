# Architecture

A single sequential manager detects effective hardware, discovers repositories, scans queued/in-progress runs, reconciles resources and schedules demand. Active repositories poll at 30 seconds (60 on low-resource hosts); idle repositories at 300 seconds. Discovery and orphan scans run at 300 and 60 seconds. The control loop samples every ten seconds without overlapping work.

SQLite uses WAL, foreign keys, busy timeouts and immediate reservation transactions. Drizzle maps repositories/jobs/runners. Reservations recheck CPU, memory, disk and global/per-repository ceilings transactionally. Terminating runners retain reservations until confirmed container removal and GitHub deregistration. Local locks exclude concurrent managers/maintenance. Exactly one host must manage each installation/instance; distributed leader election is absent.

FIFO demand is ordered by least-recently-served repository to prevent starvation. GitHub controls actual job assignment. Records retain actual runner IDs; reservations express repository/profile demand rather than exact binding. Each JIT runner accepts one job. Infrastructure failures use bounded retries/backoff; application failures remain in GitHub Actions.

The separate broker serializes validated create/start/list/remove/doctor requests on a protected Unix socket. Docker subprocesses use argument arrays without a shell. JIT credentials travel through memory/stdin, outside SQLite and container creation metadata. The broker cannot read the App key or manager database.

Containers run as UID/GID 1000 with read-only images, private tmpfs workspace/shared memory, no capabilities, privilege escalation, host mounts, networking or Docker socket. Rootless Docker runs as ci-runtime. Boot probes verify actual cgroup enforcement and network policy; failures prevent startup.

Recovery compares nonterminal reservations, labeled containers and GitHub registrations. Managed containers without active reservations are removed. Offline idle registrations in the exact instance/repository namespace can be cleaned after database loss. Busy/online orphan registrations require review. Never run old and replacement managers together.

State includes repositories, workflow runs, jobs, runners/reservations, profiles, hardware, metrics, audit events and scheduler flags. Keys/tokens/JIT credentials are not persisted. GitHub can reconstruct core demand after host loss; historical data depends on backups.
