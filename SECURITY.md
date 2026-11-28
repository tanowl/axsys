# Security Policy

AXSYS is an access-control system, so security matters. Thank you for helping
keep it and its users safe.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private reporting: go to the **Security** tab of the repository and
choose **Report a vulnerability** (private security advisory). Reports there are
visible only to the maintainers.

Please include, where possible:

- a description of the issue and its impact;
- the affected version/commit;
- steps to reproduce (proof-of-concept welcome);
- any suggested fix.

## What to expect

This is a small project maintained in spare time, so please allow a reasonable
window before public disclosure. Best effort:

- **Acknowledgement:** within ~7 days.
- **Assessment and fix:** as soon as practical for the severity.
- **Credit:** reporters are credited in the release notes unless you prefer
  otherwise.

## Supported versions

Security fixes target the latest released version on the default branch. Older
versions are not maintained.

## Scope

In scope (examples):

- Authentication/authorisation flaws (JWT, the `adapter` service account,
  privilege escalation between roles).
- Injection (SQL, command), path traversal, SSRF via the hardware adapters.
- Weak handling of stored secrets (system-user passwords, password-reset codes,
  board/device comm passwords).
- WebSocket (`/ws`) and CORS misconfiguration.
- Anything that lets an unauthenticated user control doors or read data.

Out of scope:

- Misconfiguration of your own deployment (see hardening below).
- Vulnerabilities in third-party dependencies where no AXSYS code path is
  affected (report upstream; a heads-up is still welcome).
- Physical attacks against controllers/readers.
- Denial of service from within an already-trusted network.

## How AXSYS stores secrets

For context when assessing impact:

- **System-user passwords** — bcrypt hashes (never plaintext).
- **Password-reset codes** — SHA-256 of a one-time code.
- **Board/device comm passwords** — AES-256-GCM encrypted at rest; only the
  hardware adapter ever sees plaintext.
- **JWT, DB, SMTP, MQTT credentials** — environment variables only (`.env`,
  which is gitignored and never committed).

## Deployment hardening (for operators)

- Change the default `admin` password (`password`) immediately after first login.
- Set strong, unique values for `JWT_SECRET`, `MYSQL_PASSWORD` and
  `ADAPTER_PASSWORD`; set `DEVICE_PASSWORD_KEY` if you will store board
  passwords (rotating it invalidates them).
- Expose the app only through a TLS-terminating reverse proxy; keep the API and
  database ports bound to loopback (the shipped compose does this).
- Keep the host and Docker images patched (`tools/update-stack.sh`), take regular backups, and restrict
  who can reach the controllers' network.
