# ARM64 support

Native mapping: Node x64 to linux/amd64 and X64; Node arm64 to linux/arm64 and ARM64. Unsupported hosts fail detection. No emulation is enabled. Image inspection rejects nonnative images and unexpected users. Native archive downloads require supplied SHA256 verification.

Native CI/image matrices are provided but must execute successfully before release. Reinstall better-sqlite3 and all native modules on the target; never migrate node_modules across architectures.

Portable job labels survive migration. ARM64 artifacts with native dependencies are not automatically deployable to AMD64 production. Existing Vercel/Dokploy builds remain independent.

The Playwright image includes Chromium and system libraries for an explicit Playwright version. The reusable workflow downloads a browser into the ephemeral home when the project pins a different version. Validate sandbox compatibility on the actual kernel/seccomp profile. Do not disable browser controls to bypass acceptance failures.
