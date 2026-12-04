# Final acceptance manual — WH-SPEC-001 §52–§55

This is the execution record for the final-acceptance chapters. It separates **automated**,
**manual/observed**, and **not run** evidence; a section is not "passed" because the code exists.

Candidate revision: local worktree at 2026-12-04 (uncommitted); production deployed from that
worktree and `world_harness` has migrations through `0007` applied. The earlier `8c4bbfd`
candidate record is retained in `docs/execution-records/` for history.

## §52.1 Preparation

| Requirement                                                         | Status    | Evidence                                                                                                                                                                                          |
| ------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Freeze candidate revision and dependencies                          | done      | source HEAD and lockfile; `pnpm install --frozen-lockfile` on the production host                                                                                                                 |
| Build a clean environment                                           | done      | `world_harness_clean_check` created from empty DB, migrations applied in order                                                                                                                    |
| Restore desensitised test data                                      | done      | synthetic seed only; no user private accounts                                                                                                                                                     |
| FakeProvider / simulated node / simulated phone / simulated payment | done      | `packages/models/src/fake-provider.ts`, `apps/server/src/simulations.ts`, `regions/devices` simulated connector, `packages/testing`                                                               |
| At least one real read-only model or region connection              | simulated | no real vendor key was supplied; the deployed console connected a synthetic OpenAI-compatible provider over loopback and the next chat used it. A real external account stays external-unverified |
| Register test accounts and datasets                                 | done      | `operator` owner account; synthetic `dev-world` tenant                                                                                                                                            |

## §52.2 Cold start

| Check                                                        | Status              | Evidence                                                                                       |
| ------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------- |
| Install → migrate → start centre from empty                  | **passed**          | clean-db gate: 66 tables, 97 unique indexes, 62 CHECK constraints, re-run refused              |
| Create user / register node / create region / start agent    | partially automated | `ensureBootstrap` + seed + API tests; node enrol/heartbeat tested; no physical node attached   |
| No manual DB patch or local absolute path in the start path  | passed              | `deploy/verify-clean-migrate.sh` on an empty DB; `loadConfig` rejects placeholders             |
| Stop all processes, restart, state and pending tasks recover | partially           | event-store/outbox recovery tests; production restart observed (`NRestarts=0`, projection 200) |

## §52.3 First world run

| Check                                                             | Status           | Evidence                                                                                      |
| ----------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------- |
| Create general manager / region manager / NPC / worker / verifier | seed + tests     | seed creates 4 agents of different roles; agent lifecycle tests                               |
| Create perception / archive / coding / server regions             | seed + templates | 17 seeded current regions, one per §49 template; 21 templates total (17 current + 4 retained) |
| User talks to NPC, then delegates a read-only task                | public e2e       | `agent-chat.e2e.mjs`: 4 agents, inspected one, message classified/queued                      |
| Observe real state, movement, tool activity, result, verification | partially        | projection/WS tests + e2e; no real model/tool execution loop                                  |

## §52.4 Concurrency and conflict drill

| Drill                                                 | Status    | Evidence                                                                                                                                                        |
| ----------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multiple tasks hit region/model/exclusive-tool limits | passed    | `packages/capabilities/src/leases.integration.test.ts` (C-01), `apps/server/src/load.integration.test.ts`, `packages/tasks/src/execution.ts` capacity admission |
| Queue, cancel, fairness, budget, locks                | partially | cancel/queue/capacity tested; explicit wait-time fairness boost is not implemented (recorded deviation)                                                         |
| Duplicate event/approval produces one effect          | passed    | event dedupe/outbox tests, approval single-consume tests                                                                                                        |

## §52.5 Disconnect and crash drill

| Drill                                                        | Status    | Evidence                                                                                                          |
| ------------------------------------------------------------ | --------- | ----------------------------------------------------------------------------------------------------------------- |
| Stop model request / tool / publisher / verifier / migration | partially | agent crash recovery and outbox publisher-crash tests; migration failure paths tested; no live process kill drill |
| Reconcile task state, operations, outbox, leases, UI         | passed    | `recovery.integration`, `reconnect.integration`, `continuity`, `tool-execution` unknown→reconcile                 |
| Every unknown result has an entry point                      | passed    | `result_unknown` state + `/tools/operations/:id/reconcile` + daily check                                          |

## §52.6 Security drill

| Drill                                                                   | Status                     | Evidence                                                                                              |
| ----------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| Chapter 43 attack cases and Chapter 44 security matrix                  | passed for automated cases | vault material scan, self-approval refusal, tenant-scoped login, SSRF gate, hidden-tool denial        |
| Scan logs/DB events/model requests/front-end responses for test secrets | passed in tests            | vault tests scan rows/events; model requests store metadata only                                      |
| Region UI cannot escape sandbox / external docs cannot induce privilege | passed for declarative UI  | `validateUiSpec` closed kinds/fields, semantic components binding to projection/API only; no `v-html` |
| Full penetration test                                                   | **not run**                | this is not a substitute for an independent security assessment                                       |

## §52.7 Backup and restore drill

| Drill                                                         | Status                   | Evidence                                                                                                                     |
| ------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Backup, mutate, restore to isolated environment, compare      | **not rerun this round** | `deploy/dr-drill.sh` exists; production backup taken before migration (`/root/world_harness-pre-0001-20261202.dump`, 133 KB) |
| Disaster with pending high-risk action enters restricted mode | passed in tests          | `packages/continuity/src/continuity.integration.test.ts` (SC-08) + high-risk loop reconcile                                  |
| Restore report (time, data points, failures)                  | not produced this round  | run `deploy/dr-drill.sh` and record its output before claiming a restore drill                                               |

## §52.8 Provider replacement drill

| Drill                                                      | Status              | Evidence                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Swap FakeProvider and real provider on the same capability | simulated           | the console connect route writes the key to the vault and points the default profile at the OpenAI-compatible provider; the next chat is served without restart. The provider was synthetic/loopback, not a vendor account (`model-connection.integration.test.ts`, `scripts/model-connection-ui.e2e.mjs`) |
| Upstream incompatible version blocked by contract tests    | passed in tests     | `packages/models/src/failover.test.ts`, capability contract suites, creator sandbox                                                                                                                                                                                                                        |
| Historical archive unaffected                              | passed structurally | events are immutable; provider swap does not rewrite history                                                                                                                                                                                                                                               |

## §52.9 New region creation drill

| Drill                                                              | Status              | Evidence                                                                                                                     |
| ------------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Add a public-data region only through creator + blueprint          | passed in tests     | `regions/creator/src/creator.test.ts` and the HTTP pipeline test (blueprint → package → sandbox → canary → active → retired) |
| No core business branch                                            | passed structurally | creator is a data-driven bundle; no `if (region === 'news')` branch in core                                                  |
| Deploy, test, UI, chat, task, capacity, events, memory, retirement | partial             | pipeline and UI spec tested; real deployment of a newly created bundle is not automated                                      |

## §52.10 Acceptance report

- Automated: `pnpm check` — **77 files / 857 tests** (alerts, data-governance, semantic components,
  region presence, task creation, agent definition lifecycle, approval revoke, observation
  freshness and model connection cases included).
- Clean DB: 66 tables / 97 unique indexes / 62 CHECK; re-run refused.
- Production: migrations through 0007 applied, service active, public health 200, 17 current regions
  seeded, deployed console shows 17 active template cards and the model connection panel, and a
  synthetic provider served an agent reply. Browser evidence:
  `docs/evidence/region-directory-1280x800.png`,
  `docs/evidence/model-connection-e2e-1280x800.png`,
  `docs/evidence/model-connection-chat-1280x800.png`.
- **Not run / external-unverified**: a real external model vendor account, real RSS feed, real SSH
  server control, physical phone/ADB, S3 artifact store, full restore drill, independent penetration
  test.
- Known deviations are listed in `docs/execution-records/2026-12-02-spec-audit.md` and in the
  §51/§52 notes above; they are not counted as passes.

## §53 Completion definitions

| Definition                                                                                                                                                                                                                                                                                                 | Status                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Single work package complete (code, schema, migration, permissions, events, errors, cancel/timeout, unit/integration/fault tests, docs, repeatable run)                                                                                                                                                    | mostly; see per-package tests and this manual's "not run" rows         |
| Stage complete (all mandatory work packages, gate evidence, no regression, external blockers separated)                                                                                                                                                                                                    | yes for the automated stages; external blockers listed                 |
| Complete system (centre running, multi-model/controlled concurrency, specialised agents, real region permissions, nodes, capabilities, tasks/leases, perception, archive, memory, knowledge, independent verification, chat/approval, live map, region creation/optimisation, backup/restore, global stop) | automated/structural yes; real external integrations remain unverified |
| New region without core changes; provider swap without task breakage; idle NPC no cost; every agent has a work record; high-risk actions cannot bypass approval by prompt                                                                                                                                  | tested by creator/failover/activity/verification/approval suites       |

## §54 Glossary and fixed decisions

The terminology in §54 is reflected in the code names and `docs/acceptance-matrix.md`; no separate
runtime artefact is required. The 16 fixed decisions are covered by the architecture tests and the
matrix rows (server-first, modular monolith, event sourcing, PostgreSQL, region bundles, leases,
verification, etc.).

## §55 Execution records

- `docs/execution-records/2026-12-02-stages-0-12.md`
- `docs/execution-records/2026-12-02-acceptance-closure.md`
- `docs/execution-records/2026-12-02-spec-audit.md`
- `docs/execution-records/2026-12-04-takeover-closure.md`
- `docs/execution-records/2026-12-04-region-catalogue-model-connection.md`
- This manual adds the final-acceptance status; it does not replace the per-stage records.
