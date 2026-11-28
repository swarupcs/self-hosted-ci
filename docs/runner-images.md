# Approved runner images

Images are immutable digest references in central profiles and independently in worker YAML. Runner Images shows architecture, digest and approval; Servers → Manage `verify-images` requests local broker verification. Actual local availability is reported in each server's `capabilities.images`. A missing, mismatched, rootful or foreign-architecture image fails closed.

Existing runner Dockerfiles, native AMD64/ARM64 build workflow and non-root entrypoint are preserved. Build images using the existing `scripts/build-images.sh` and reviewed image workflow. Do not promote unreviewed images automatically. In this revision preloading, rollback and release approval are controlled manual operations: drain, update reviewed native digests, pull using the restricted runtime account, verify runtime, restart services, recheck dashboard health and reactivate.

Playwright images retain preinstalled system dependencies and the existing sandbox requirements. Do not run `sudo playwright install-deps`, privileged containers or disable sandboxing to bypass acceptance failures. Native ARM64 browser acceptance remains required.
