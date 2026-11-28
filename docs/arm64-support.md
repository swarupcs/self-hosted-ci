# ARM64 support

Native mapping: Node x64 to linux/amd64 and X64; Node arm64 to linux/arm64 and ARM64. Unsupported hosts fail detection. No emulation is enabled. Image inspection rejects nonnative images and unexpected users. Native archive downloads require supplied SHA256 verification.

Native CI/image matrices are provided but must execute successfully before release. Reinstall better-sqlite3 and all native modules on the target; never migrate node_modules across architectures.

Portable job labels survive migration. ARM64 artifacts with native dependencies are not automatically deployable to AMD64 production. Existing Vercel/Dokploy builds remain independent.

Playwright libraries are installed at image build for an explicit version; projects download matching Chromium without sudo/--with-deps. Validate sandbox compatibility on the actual kernel/seccomp profile. Do not disable browser controls to bypass acceptance failures.
