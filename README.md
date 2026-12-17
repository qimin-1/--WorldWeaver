# WorldWeaver

[简体中文](README.zh.md) · [Contributing](CONTRIBUTING.md) · [Architecture](ARCHITECTURE.md) · [Security](SECURITY.md)

A model-agnostic runtime for AI worlds: regions, agents, tasks, tool leases, events,
memory and audit, all behind one set of protocols. It implements an internal design
specification (WH-SPEC-001); this repository is the implementation, and the acceptance
matrix below is the public record of what it proves.

This is **Product tier** (§17.0): it runs on a server, has CI, versioned migrations and a
single aggregate verification gate.

Current scope follows specification **v1.1.0**: world kernel, core regions, active discovery,
creator, replica, review, a dedicated Pi worker and one real Pi sample. The seed creates one
region for each of the **17 current templates** in §49; the **4 legacy-retained templates** stay
in the directory and are not activated. World layout is persisted
per tenant with optimistic versions; account deletion and cross-region artifact transfer are
governed and audited. Discovery saves a query, searches GitHub/Gitee/npm,
deduplicates candidates by repository, ranks them against the query, locks a commit and scores
evidence with timestamps; caller-supplied scores have no API. Historical news, quant, commerce and
media implementations remain in the tree as `legacy-retained`; they are not current expansion
targets. Pi is the only real third-party runtime adapter. Android/ADB and real vendor connectors
remain unverified.

## What it gives you

Think of it as an operating system for a **world** rather than a chat session: agents live in
regions, hold tool leases, take tasks, remember things, and are audited. The point is not that
agents can call tools — it is that the system stays correct when they misbehave.

Each line below maps to an automated test in this repository (see the
[acceptance matrix](docs/acceptance-matrix.md), 54 cases, all `verified`).

**Agents and models**

- One agent can switch model profiles mid-life without losing identity or version; the next call is served by the other provider.
- A provider failure fails over across a 3-provider chain, names the providers it tried, and refuses on privacy, budget or request grounds instead of silently degrading.
- An idle agent makes **zero** model calls (verified across 240 heartbeat/timer ticks). You do not pay for characters standing still.
- A crashed agent is detected by stale heartbeat and recovered; a live one is refused.

**Regions and tools**

- An agent outside a region cannot see or call that region's tools — visibility is filtered at the gateway, not by convention.
- Two tasks wanting the same exclusive tool get a lease; a stale lease holder returning after a disconnect is rejected by fencing token.
- A region can be paused, drained, quarantined or failed, and each state refuses work differently (`degraded` still accepts).
- A region is a manifest plus an adapter, so a failed contract run can never be promoted.

**Memory and perception**

- Two sources that disagree are both kept, with provenance — no silent overwrite.
- A query for private region memory is scope-filtered in the query itself.
- A vector index failure degrades to a scan and a rebuild repairs it, rather than losing recall silently.
- An offline device is reported as stale with a timestamp, never as "live".
- Memory deletion clears the index entry and pointer, so a stale entry cannot resurface.

**High-risk actions and secrets**

- Vault material never leaves the vault except through a grant; rows and events are scanned to prove it did not leak.
- Changing parameters after approval invalidates the approval (`approval_changed`); the same approval cannot be consumed twice.
- An executor cannot approve itself.
- A payment provider timeout is reconciled, never charged twice; a pending reconciliation survives disaster recovery.
- Backups and logs are checked for credential material by the DR drill, not trusted by assertion.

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
pnpm check                    # typecheck + lint + format + full PostgreSQL tests
pnpm test:unit                # explicit quick unit-only run (integration tests skip)

# apply every migration in order (the init migration plus any incremental ones)
for migration in packages/events/migrations/*.sql; do
  psql "$WH_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
```

`pnpm check` is the single aggregate gate. It requires `WH_TEST_DATABASE_URL` pointing at a dedicated, migrated test database and refuses to start if integration tests would be skipped. `pnpm test:unit` is the explicit fast unit-only command; its skipped integration tests are not a full pass. A change is not "verified" until the full gate passes.

`pnpm build` compiles the 3D console (`apps/console`) into `apps/console/dist`, which the centre
serves at `/`. For front-end work, run Vite against the API through its proxy instead of rebuilding:

```bash
pnpm --dir apps/console dev                                  # proxy target 127.0.0.1:18095 (SSH tunnel)
WH_DEV_PROXY=http://127.0.0.1:8095 pnpm --dir apps/console dev  # or a local centre on 8095
```

## Configuration

All configuration comes from the environment; every key is documented in `.env.example`.
Nothing reads `process.env` outside the config module — that keeps one source of truth
(C19). Production refuses to start if a required secret is missing or a weak default is
still in place.

## Directory map

| Path                     | What lives there                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `apps/server`            | Centre API and control plane (HTTP surface)                                                |
| `apps/worker`            | Outbox/retention sweeps and the standalone Pi code-task worker                             |
| `apps/console`           | 3D miniature-city operator console (Three.js) — the served front end                       |
| `apps/web`               | Earlier 2D console (legacy reference; served only when `apps/console` is not built)        |
| `apps/node-agent`        | Cross-platform node agent (server/PC/phone gateway)                                        |
| `packages/protocol`      | **Single source of truth**: ids, time, errors, event envelope                              |
| `packages/kernel`        | Module lifecycle and wiring                                                                |
| `packages/events`        | Event store, outbox, projections, replay, **database schema**                              |
| `packages/identity`      | Tenants, principals, sessions, auth                                                        |
| `packages/agents`        | Agent definitions, instances, context assembly                                             |
| `packages/models`        | Model gateway: providers, profiles, concurrency, budgets                                   |
| `packages/regions`       | Region catalogue, presence sessions, capacity, drain                                       |
| `packages/capabilities`  | Capability catalogue and the tool gateway                                                  |
| `packages/tasks`         | Task specs, state machine, cancellation, roll-up, idempotency                              |
| `packages/observations`  | Observation intake, dedupe, digital twins                                                  |
| `packages/memories`      | Memory write governance, scoped retrieval, search index                                    |
| `packages/knowledge`     | Knowledge publication and expiry                                                           |
| `packages/artifacts`     | Artifact metadata and authorised download                                                  |
| `packages/policies`      | RBAC/ABAC decisions, risk, approval rules                                                  |
| `packages/vault`         | SecretProvider interface (metadata only in DB)                                             |
| `packages/verification`  | Evidence grades and independent verification                                               |
| `packages/nodes`         | Node enrolment, heartbeats, reconnect backfill                                             |
| `packages/continuity`    | Region export/import, replay proof, node replacement, isolation                            |
| `packages/simulations`   | High-risk loop and simulated providers                                                     |
| `packages/ui-projection` | World Projection: the read model every frontend consumes                                   |
| `regions/*`              | Current coding/discovery/replica/creation regions plus retained historical implementations |
| `deploy/`                | Migration, backup, DR and the pinned Pi runtime sample                                     |
| `tests/`                 | Acceptance-matrix and global setup (integration tests live beside the code)                |
| `docs/`                  | Acceptance matrix, performance baseline, browser evidence                                  |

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

## Model connection

The console's **接入** panel is the operator path for a model API. It accepts a display name, a
slug, an OpenAI-compatible base URL, a model name and an API key. The key is written to the
configured `SecretProvider`; the database stores only `secret:<id>` and provider metadata. Re-saving
the same slug rotates the secret. **测试** calls the provider's `GET /models` without spending
tokens, and the default profile is pointed at the new provider in the same transaction, so the next
agent chat uses it without a restart.

HTTP: `POST /api/v1/models/providers` (owner), `POST /api/v1/models/providers/:slug/test` (owner),
`POST /api/v1/models/providers/:slug/disable` (owner), `GET /api/v1/models/providers` and
`GET /api/v1/models/profiles` (operator). No response contains credential material.

## Deploy

Deployment procedures, the clean-install migration proof and the disaster-recovery drill live in
`deploy/`. They assume a Linux host with PostgreSQL 18; every credential is read from the
environment or a `.pgpass` file outside the repository.

Encrypted backups: install `deploy/world-harness-backup.service` and
`.timer` on the host, and create `WH_BACKUP_PASSPHRASE_FILE` (default
`/root/.world-harness/backup-passphrase`, mode 0600) outside this repo. The timer writes an
AES-256-GPG bundle containing the PostgreSQL dump and artifact bytes to `/var/backups/world-harness`;
the script decrypts and compares the bytes before printing `BACKUP_OK`. It intentionally does not
prune old backups automatically.

## Real Pi RPC sample

The sample locks `@earendil-works/pi-coding-agent` to **1.7.0** and upstream commit
`fb0fe823539f6d04850f6e34748c01f01f212e1f` (MIT). It uses the official `RpcClient`, persistent
operation records, real cancellation and workspace hashes. A production-grade
`DatabasePiOperationStore` can keep those records in the central `tool_operations` table, bound to
a running `task_attempt`; operation metadata still omits the task goal. The model endpoint is a
deterministic loopback fixture: Pi and its tools run for real, but no external model or real
repository is used.

```bash
pnpm build
npm --prefix deploy/pi-runtime ci --ignore-scripts
node deploy/pi-runtime/verify-sample.mjs
```

The production composition boundary is a dedicated worker with a minimised environment. Upstream
`RpcClient` inherits its parent environment, so it must not be launched inside the centre process
with centre credentials.

## Pi code-task worker

`apps/worker/src/pi-main.ts` is the standalone composition. It is disabled unless
`WH_PI_WORKER_ENABLED=true`; `WH_PI_WORKER_TENANT_ID` fixes the only tenant it may serve,
`WH_PI_WORKER_ALLOWED_ROOT` is an absolute workspace root, and `WH_PI_WORKER_CLI_PATH`,
`WH_PI_WORKER_AGENT_DIR`, `WH_PI_WORKER_SESSION_DIR` and `WH_PI_WORKER_MODEL` point at the pinned Pi
runtime. Database access uses the ordinary `WH_DB_*` keys. The worker consumes only running
attempts whose spec declares `data_scope.code_task`, bounds the workspace name inside the root,
writes central `tool_operations` rows linked to the attempt, and acknowledges cancellation instead
of restarting the task.

```bash
pnpm build
node apps/worker/dist/pi-main.js
```

Run it in a separate process environment that contains no centre session keys, vault material or
unrelated model credentials. The loop exits on `SIGINT`/`SIGTERM` after closing its pool.

## Agent runtime

`apps/server/src/agent-runtime/` is what makes the agents act. It is off until
`WH_AGENTS_ENABLED=true`; with it off, a chat message gets the single-shot reply the message route
has always given. It needs one connected model provider — either the `WH_MODEL_*` settings or the
console's connection panel, which keeps the key in the vault. None connected is reported in the
startup log, not refused: the rest of the product keeps serving, and agents answer with a failure
notice until one is.

Two kinds of turn, both run inside the server process:

- **Conversation.** A free agent answers a message from its inbox. It holds no task and no region,
  so it sees only `create_task` and `list_tasks`; a request that needs real data or a change
  becomes a queued task.
- **Task.** A dispatched task (one whose spec does not declare `data_scope.code_task`, which the
  Pi worker owns) is run to completion. The agent starts outside every region with only
  `enter_region`; entering reveals that region's capabilities; `leave_region` takes them away.
  Every capability call goes through `invokeTool`, which re-checks the task allowance, the
  presence session, approval and leases against the database on each call.

A finished task turn is verified before it can succeed: the answer must be present and complete,
at least one capability call must have succeeded when the task allows capabilities, and the
gateway's own operation rows must agree with what the turn claims. With `WH_AGENTS_JUDGE_ENABLED`
an independent model call, under the principal `verifier:centre` and given only the tool output
and the answer, also has to find the answer grounded. A failed or unrunnable verification marks
the task `failed`; a turn that hit the step limit or was stopped parks it as `blocked`; a cancel
request is acknowledged as `cancelled`. Nothing is left `running` unattended, including after a
restart: on start the runtime puts abandoned work back to `blocked` and mid-turn agents back to
`idle`.

Capabilities the centre executes itself are registered in `executors.ts` and offered only where
they are both implemented and in the tenant's catalogue. Today that is `server.metrics.read.v1`,
which reads the newest heartbeat each node reported. Settings: `WH_AGENTS_POLL_MS`,
`WH_AGENTS_MAX_STEPS`, `WH_AGENTS_MAX_OUTPUT_TOKENS`, `WH_AGENTS_STEP_TIMEOUT_MS`,
`WH_AGENTS_MAX_CONCURRENT_TURNS`.

## Node agent

`apps/node-agent` reports a machine to the centre and runs that machine's read-only capabilities.
On the machine itself, as root, from the installed tree: `node scripts/enrol-node.mjs` signs in
once, declares what the installed build implements and writes `/etc/world-harness-node.env` (mode
600). `deploy/world-harness-node-agent.service` then runs the agent as an unprivileged transient
user (`systemctl enable --now world-harness-node-agent`). It only dials out — one heartbeat every
15 seconds carrying numbers, never a log line or a command line — and needs no inbound port.

A machine that should not receive the whole checkout runs the single-file bundle instead:
`pnpm --dir apps/node-agent bundle` writes `dist/agent.mjs` (Node 20+, self-contained); copy it to
`/opt/world-harness-node/agent.mjs` and use `deploy/world-harness-node-agent-bundle.service`. The
entry guard compares resolved paths, so the same bundle starts whether it is named `main.js` or
`agent.mjs`.

## Layout and data governance

`GET /api/v1/world/layout` returns the tenant's visual placements separately from the world
projection; `PUT /api/v1/world/layout` requires `expected_version` and answers `VERSION_CONFLICT`
instead of overwriting a newer layout. `DELETE /api/v1/world/layout` removes only the visual layout.
`POST /api/v1/data/deletion-requests` returns a hash-bound preview, and
`POST /api/v1/data/deletion-requests/:id/execute` requires that hash; the last active owner and
tasks still running are refused. Artefact movement between regions goes through
`POST /api/v1/data/transfers`, requires a different approver for private/sensitive content, and is
completed as an artifact reference with audit events.

## Real active discovery evidence

`scripts/discovery-pi-real.mjs` saves a query, runs real GitHub/npm search connectors, records a
`discovery_search_run` (including per-source failures), deduplicates cross-source candidates,
ranks them against the query, reads real repository metadata at a locked commit and produces a
scored proposal. It asserts timestamped evidence, null-score unknown dimensions and the official
Pi repository; it never installs or executes candidate code. Run it after `pnpm build` with
`WH_TEST_DATABASE_URL` set.

## Verification

- `pnpm check` — **79 test files / 874 tests**, zero skipped; typecheck, lint, format, service and
  3D console build (1,716 modules) currently pass. 17 of those tests cover the console's label
  mapping, formatting helpers and deterministic RNG.
- `scripts/console-smoke.e2e.mjs` — deployed-console smoke: login, `/api/*` status codes,
  `/ws` delivery, a non-empty WebGL frame, time presets and a live inspector opened from the
  command palette (`WH_BASE_URL`, `WH_USER`, `WH_PASS` from the environment).
- `docs/acceptance-matrix.md` — all 54 global acceptance cases with the test that proves each,
  plus the v1.1.0 discovery, replica, Pi, layout, governance and model-connection evidence.
- `docs/performance-report.md` — append/projection latency baseline (regression reference, not a
  capacity guarantee).
- `scripts/layout-persistence.e2e.mjs` — real-browser drag, versioned save and reload restoration.
- `scripts/connections-ui.e2e.mjs` and `scripts/model-connection-ui.e2e.mjs` — deployed console
  directory/entry checks, plus an isolated-tenant save → health probe → agent reply through a
  synthetic OpenAI-compatible provider.
- `packages/kernel/src/data-lifecycle.integration.test.ts` and
  `apps/server/src/read-api.integration.test.ts` — deletion/transfer behaviour and routed guards.
- `deploy/dr-drill.sh` — dump, isolated restore, 26-table comparison, event/outbox fingerprint and
  credential scan.
- `docs/evidence/` — screenshots from the real-browser checks (`pnpm test:e2e`,
  `pnpm test:e2e:agents`, `pnpm test:e2e:webgl`, `scripts/layout-persistence.e2e.mjs`,
  `scripts/connections-ui.e2e.mjs`, `scripts/model-connection-ui.e2e.mjs`).

`pnpm check` is the authoritative gate for every change.
