# World Harness (AI World OS)

A model-agnostic runtime for AI worlds: regions, agents, tasks, tool leases, events,
memory and audit, all behind one set of protocols. It implements an internal design
specification (WH-SPEC-001); this repository is the implementation, and the acceptance
matrix below is the public record of what it proves.

This is **Product tier** (§17.0): it runs on a server, has CI, versioned migrations and a
single aggregate verification gate.

## Prerequisites

| Item       | Version used for verification                             | Notes                                            |
| ---------- | --------------------------------------------------------- | ------------------------------------------------ |
| Node.js    | **24.19.0** (`.node-version`)                             | `>=24.19.0` required; pnpm 11 needs it           |
| pnpm       | **11.7.0** (`packageManager`)                             | `corepack enable` then `pnpm -v`                 |
| PostgreSQL | **18.6**                                                  | core fact layer; 16+ should work but is untested |
| OS         | Linux for the server; Windows/macOS for local development |                                                  |

## Install, run, verify

```bash
pnpm install
cp .env.example .env          # then fill in the database password
pnpm check                    # typecheck + lint + format + tests

# apply every migration in order (the init migration plus any incremental ones)
for migration in packages/events/migrations/*.sql; do
  psql "$WH_DB_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
```

`pnpm check` is the single aggregate gate. A change is not "verified" until it passes.

## Configuration

All configuration comes from the environment; every key is documented in `.env.example`.
Nothing reads `process.env` outside the config module — that keeps one source of truth
(C19). Production refuses to start if a required secret is missing or a weak default is
still in place.

## Directory map

| Path                     | What lives there                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| `apps/server`            | Centre API and control plane (HTTP surface)                                                      |
| `apps/web`               | World map and console (frontend)                                                                 |
| `apps/node-agent`        | Cross-platform node agent (server/PC/phone gateway)                                              |
| `packages/protocol`      | **Single source of truth**: ids, time, errors, event envelope                                    |
| `packages/kernel`        | Module lifecycle and wiring                                                                      |
| `packages/events`        | Event store, outbox, projections, replay, **database schema**                                    |
| `packages/identity`      | Tenants, principals, sessions, auth                                                              |
| `packages/agents`        | Agent definitions, instances, context assembly                                                   |
| `packages/models`        | Model gateway: providers, profiles, concurrency, budgets                                         |
| `packages/regions`       | Region catalogue, presence sessions, capacity, drain                                             |
| `packages/capabilities`  | Capability catalogue and the tool gateway                                                        |
| `packages/tasks`         | Task specs, state machine, cancellation, roll-up, idempotency                                    |
| `packages/observations`  | Observation intake, dedupe, digital twins                                                        |
| `packages/memories`      | Memory write governance, scoped retrieval, search index                                          |
| `packages/knowledge`     | Knowledge publication and expiry                                                                 |
| `packages/artifacts`     | Artifact metadata and authorised download                                                        |
| `packages/policies`      | RBAC/ABAC decisions, risk, approval rules                                                        |
| `packages/vault`         | SecretProvider interface (metadata only in DB)                                                   |
| `packages/verification`  | Evidence grades and independent verification                                                     |
| `packages/nodes`         | Node enrolment, heartbeats, reconnect backfill                                                   |
| `packages/continuity`    | Region export/import, replay proof, node replacement, isolation                                  |
| `packages/simulations`   | High-risk loop and simulated providers                                                           |
| `packages/ui-projection` | World Projection: the read model every frontend consumes                                         |
| `regions/*`              | Region bundles (coding, news, discovery, optimization, creator, devices, quant, commerce, media) |
| `deploy/`                | Migration, DR-drill and clean-install verification scripts                                       |
| `tests/`                 | Acceptance-matrix and global setup (integration tests live beside the code)                      |
| `docs/`                  | Acceptance matrix, performance baseline, browser evidence                                        |

Dependencies point **downward**: `apps/*` → `packages/*`; `protocol` depends on nothing above
it. No module imports another module's internals.

## Migrations

There is an immutable init migration, `packages/events/migrations/0000_init_core.sql`, plus
numbered incremental migrations generated from `packages/events/src/schema.ts`:

```bash
cd packages/events && npx drizzle-kit generate --name=describe_the_change
```

Apply them **in filename order** to an empty database (the README command above). Applied
migrations are immutable: re-running the init migration against a populated database fails on
the first `CREATE TABLE` rather than half-applying. When the schema changes, generate a new
numbered migration — never edit an applied one.

## Secrets

Never in the repository, never in logs, never in a model request (§4.7). Local
development: `.env` (git-ignored). Server: PostgreSQL `.pgpass` (mode 0600) plus a
restricted credentials file, both outside the repo. `.env.example` documents every key.

## Deploy

Deployment procedures, the clean-install migration proof and the disaster-recovery drill live in
`deploy/`. They assume a Linux host with PostgreSQL 18; every credential is read from the
environment or a `.pgpass` file outside the repository.

## Verification

- `docs/acceptance-matrix.md` — all 54 global acceptance cases with the test that proves each.
- `docs/performance-report.md` — append/projection latency baseline (regression reference, not a
  capacity guarantee).
- `docs/evidence/` — screenshots from the real-browser checks (`pnpm test:e2e`,
  `pnpm test:e2e:agents`).

`pnpm check` is the authoritative gate for every change.
