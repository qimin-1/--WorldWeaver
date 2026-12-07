# Security policy

## Reporting a vulnerability

Do not open a public issue. Use this repository's **Security → Report a
vulnerability** flow and describe what you did, what happened, and the impact you
believe it has. Expect an acknowledgement within a few days; a valid report gets
a fix and a short advisory, with credit unless you prefer otherwise.

## What this software is

A server-side runtime that executes tasks on behalf of AI agents, across machines
it can reach, with tools that can run shell commands and call models. When it is
deployed, it is a privileged system. Treat its configuration the way you would
treat an SSH config.

## In scope

- **Authentication and tenancy** — crossing a tenant boundary, reading another
  tenant's rows, or a session that survives revocation.
- **Authorization** — a task being dispatched without clearing its approval, a
  tool lease being used outside its scope, a policy that can be bypassed.
- **Command execution** — a value that reaches a shell without quoting. Scanned
  content (file contents, process names, container labels, certificate subjects)
  is data and must never gain command authority.
- **Prompt injection through scanned data** — content discovered on a scanned
  machine influencing an agent's instructions. Discovery results are evidence,
  not instructions.
- **Credential handling** — a secret being logged, stored outside the vault,
  included in a model request it does not need, or exposed on a rendered surface.
- **SSRF** — an outbound request to a loopback, link-local, private or reserved
  address. The `net` package validates literally, by DNS resolution, and again on
  every redirect; a path that skips one of those is a bug.
- **Migration and backup** — a dump that contains database credentials, a
  restore that silently drops rows, a migration that leaves the schema
  inconsistent.

## Out of scope

- Vulnerabilities in PostgreSQL, Node.js or a model provider.
- Anything that requires the attacker to already control the host or the
  deployment configuration.
- The inherent risk of pointing a node agent at machines you are authorised to
  scan but have misconfigured.

## Design commitments

- **One source of truth for configuration.** Every environment key is documented
  in `.env.example`; nothing outside the config module reads `process.env`.
  Production refuses to start on a missing secret or a weak default.
- **Explicit boundaries on payloads.** JSON Schemas plus runtime validation at
  the edge; an unvalidated payload does not reach a handler.
- **No retry that hides a fault.** A retry has a bound and reports exhaustion.
  Swallowing an error to keep going is treated as a defect, not a resilience
  feature.
- **Least privilege on the database.** Separate owner / migrator / read-only
  roles; the runtime does not run as a superuser.
- **Backups are verified, not assumed.** The restore drill restores into a fresh
  database and compares per-table counts, an event fingerprint and the outbox
  state; it also asserts the dump contains no database password.
- **The published tree carries no secrets, personal paths, hostnames or
  addresses.** Tests and documentation use `192.0.2.0/24`,
  `198.51.100.0/24`, `203.0.113.0/24` and `example.com`.

## Operating safely

- Keep `.env` out of version control (it is in `.gitignore`); the example file
  carries placeholders only.
- Run the migration gate against an empty database before applying a schema
  change to a live one.
- Keep the read-only role read-only; a debugging session that needs writes is a
  temporary escalation, not a configuration change.
- Rotate a credential the moment it may have been exposed — history rewriting
  does not un-expose a value that was ever reachable.

## Supported versions

The `main` branch and the latest tagged release. Older commits are not
maintained.
