# Release Guide

## Interactive SSH login in 2.1.21

SSH connections can be saved without a password. Open a terminal to respond to the server's password, verification-code or other keyboard-interactive prompts. Each prompt is scoped to its WebSocket and request ID; answers are used for that connection only and are not saved or recorded as terminal input. Empty challenge rounds are acknowledged automatically. Cancelling or closing the connection discards pending answers. Each prompt expires after two minutes; each SSH handshake has a three-minute overall limit.

When editing, leaving the password field blank preserves the existing password. Select **Enter password on connection** to remove the stored password when saving. Connection tests remain noninteractive: save and open the connection to test an interactive login. Terminal authentication covers direct, proxy and jump-host connections; standalone background transfer connections still require stored credentials.

## SSH authentication in 2.1.20

SSH tests and terminal connections now fall back to keyboard-interactive password authentication, including proxy and jump-host connections. A single hidden `Password:` prompt can use the configured password; an empty follow-up prompt is acknowledged. OTP, password-change and multiple-prompt challenges require interactive input and are not filled with the stored password. Public-key authentication remains unchanged.

## Release Assets

The desktop release workflow publishes the following assets for each `v${version}` tag:

- Windows installer (`.exe`) and portable archive (`-portable.zip`)
- Linux AppImage and Debian package
- macOS disk images for supported architectures
- `SHA256SUMS.txt` for integrity verification

Verify a downloaded release asset with the matching entry in `SHA256SUMS.txt` before distribution.

## Desktop Compatibility

Desktop packages use Electron 44. Building them requires Node.js 22.12 or later. The packaged macOS application requires macOS 13 or later; Windows and Linux desktop packages are published only for 64-bit architectures.

## Docker Release Asset

The all-in-one Dockerfile shares workspace dependencies across three independent build stages. To verify cache reuse, build twice with the same BuildKit builder and `--progress=plain`, changing only a frontend source file between builds. The backend and remote-gateway compilation steps should report `CACHED`.

For Docker versions produced by the atomic publication workflow, the same GitHub Release also contains `fantetic-terminal-docker-release-${version}.json`. A manifest with `status: complete` records the source revision, immutable image digests, and required platforms for the distributed release set.

## Code Signing

Desktop releases use code signing when the corresponding CI credentials are configured. If signing credentials are absent, the workflow still publishes unsigned artifacts and emits a warning in the build log.

Unsigned Windows and macOS applications can trigger operating-system security warnings. Do not treat an unsigned artifact as equivalent to a production-signed release.

## Quality and Security Check Failures

`Quality checks` runs dependency auditing independently from the `verify` job. A new vulnerability advisory can make an unchanged lockfile fail `audit`; strict type checks, behavior tests, and runtime builds still run to completion. HIGH/CRITICAL findings remain blocking for the audit job. Registry failures, invalid reports, and scanner execution failures also remain failures.

Root and Electron lockfiles are both audited, including development dependencies. Download the `npm-audit-<revision>` artifact and read the job summary to identify affected packages. The security workflow retains secret scanning, CodeQL, image builds, and the all-in-one startup/restart/shutdown smoke test. Trivy still fails on HIGH/CRITICAL findings with available fixes and uploads `trivy-<image>-<revision>` JSON reports even when findings fail the scan. A clean report is not a guarantee that a release has no vulnerabilities.

The desktop and Docker tag workflows do not depend on the quality or security workflows: their `needs` dependencies refer only to jobs within their own publishing workflow. A red audit is not itself a packaging failure. Branch protection may require these checks before merging; repository protection configuration is separate and is not changed here. Inspect the failed job before retrying a release or changing policy. Do not remove security checks to conceal an unresolved advisory.

At the time of the 2.1.11 preparation, a local audit reported 15 HIGH/CRITICAL findings in the root lockfile and 4 in Electron. These are audit report counts, not necessarily unique advisories, and will change with the registry database. This CI change does not fix those dependencies. Dependency remediation must be reviewed and tested separately; release consumers should assess the published reports before deployment.

## Dependency Remediation and Development Tools

The follow-up remediation updates the vulnerable Axios, Vue, Nodemailer, proxy-addr, brace-expansion, Undici and http-cache-semantics versions in the root/Electron locks. The HIGH/CRITICAL policy is unchanged. The local audit after remediation reports zero HIGH/CRITICAL findings in both locks; moderate advisories still remain and audit results can change as new advisories are published.

The latest published `braces` version still has an unresolved HIGH advisory. Rather than ignoring that advisory or disguising its version, the development-only dependency chains introducing it have been removed: backend development uses `ts-node` directly by default. Run `npm run dev:watch -w @fantetic-terminal/backend` for automatic restarts on file changes. The gateway development script uses Node's built-in `--watch` with `ts-node`, and the single guacamole-lite security patch uses Git instead of `patch-package`. Use Node.js 20.13+ (Node.js 22.12+ for desktop builds) and Git for development installs. All Node builder images include Git, and GitHub desktop runners provide Git. Patch installation validates the existing file content, is idempotent, and fails if Git is missing or the patch cannot apply.

Production `npm ci --omit=dev` skips build-time patch application, as before. Docker gateway/all-in-one images must keep copying the verified patched guacamole-lite module from the builder; production runtimes do not require Git. Do not remove that copy step. The real patch behavior tests cover authenticated token handling, invalid token rejection and protocol negotiation.
