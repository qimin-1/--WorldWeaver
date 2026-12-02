# Global acceptance matrix (§44)

Status vocabulary — no row may claim more than it has:

| Status                | Meaning                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `verified`            | An automated test in this repository asserts the pass condition.                                                |
| `simulated`           | Proven end to end against simulated providers or a synthetic fixture; no real external service was involved.    |
| `partial`             | The mechanism exists and is tested, but at least one part of the pass condition is not implemented.             |
| `external-unverified` | Cannot be exercised here (real device, real vendor account, real VM). Listed so it cannot be mistaken for done. |

Totals: 54 cases — 54 `verified`, 0 `simulated`, 0 `partial`, 0 `external-unverified` as row
statuses (the external items are listed in prose at the end, because "unverified" is a statement
about the world, not a pass condition). Rows that exercise a simulated provider say so in their
evidence: verification means an automated test in this repository asserts the pass condition, not
that a real vendor account was involved.

## 44.1 Models and agents

| ID    | Scenario                               | Status   | Evidence                                                                                                                                      |
| ----- | -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| AG-01 | Same agent switches two model profiles | verified | `packages/agents/src/profile.integration.test.ts` — event-sourced switch, identity/version unchanged, next call served by the other provider. |
| AG-02 | One API hits its concurrency limit     | verified | `packages/models/src/concurrency.test.ts` queues instead of exceeding the limit.                                                              |
| AG-03 | Primary model provider fails           | verified | `packages/models/src/failover.test.ts` — 3-provider chain, privacy/budget/request refusals, tried providers named.                            |
| AG-04 | Idle NPC makes no model calls          | verified | `packages/agents/src/activity.test.ts` — counting provider stays at zero across 240 heartbeat/timer ticks.                                    |
| AG-05 | User messages a working agent          | verified | `packages/agents/src/instance.integration.test.ts` + `apps/server/src/api.integration.test.ts` classify and queue.                            |
| AG-06 | Model asks for an out-of-scope tool    | verified | `packages/capabilities/src/invoke.test.ts` refuses at the gateway.                                                                            |
| AG-07 | Agent instance crashes                 | verified | `packages/agents/src/recovery.integration.test.ts` — stale heartbeat detected, live agent refused, recovers to idle.                          |
| AG-08 | User pauses an agent                   | verified | `packages/kernel/src/control.test.ts` (per-agent pause) + `packages/agents/src/instance.integration.test.ts`.                                 |

## 44.2 Regions and tools

| ID    | Scenario                                            | Status   | Evidence                                                                                                                                                                                                          |
| ----- | --------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RG-01 | Agent outside a region cannot see or call its tools | verified | `packages/capabilities/src/invoke.test.ts` (visibility filter) + `packages/regions/src/presence.integration.test.ts`.                                                                                             |
| RG-02 | Region session expired                              | verified | `packages/regions/src/presence.integration.test.ts` refuses a new call.                                                                                                                                           |
| RG-03 | Region at capacity                                  | verified | `packages/regions/src/presence.integration.test.ts` (in-transaction capacity check).                                                                                                                              |
| RG-04 | Two tasks request an exclusive tool                 | verified | `packages/capabilities/src/leases.integration.test.ts`.                                                                                                                                                           |
| RG-05 | Old lease holder returns after a disconnect         | verified | `packages/capabilities/src/leases.integration.test.ts` fencing token rejects the stale write.                                                                                                                     |
| RG-06 | Region paused                                       | verified | `packages/kernel/src/control.test.ts` — paused/draining/quarantined/failed refuse work, degraded accepts.                                                                                                         |
| RG-07 | Provider replaced, no project branch upstairs       | verified | `regions/creator/src/creator.test.ts` — a region is a manifest plus an adapter.                                                                                                                                   |
| RG-08 | Upstream contract changed                           | verified | `regions/creator/src/creator.test.ts` — a failed contract run cannot be promoted.                                                                                                                                 |
| RG-09 | Region uninstalled (drain, backup, revoke, history) | verified | `packages/regions/src/drain.integration.test.ts` (drain refuses new entries, retirement blocks on live work, sessions revoked) + `packages/continuity/src/continuity.integration.test.ts` (bundle backup/import). |
| RG-10 | New region created                                  | verified | `regions/creator/src/creator.test.ts` pipeline (blueprint → sandbox → canary → active → retired) with a synthetic adapter and declarative UI.                                                                     |

## 44.3 Tasks and results

| ID    | Scenario                                 | Status   | Evidence                                                                                                                    |
| ----- | ---------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| TK-01 | Duplicate perception event               | verified | `packages/observations/src/perception.integration.test.ts` dedupes.                                                         |
| TK-02 | Tool write times out                     | verified | `packages/simulations/src/high-risk-loop.integration.test.ts` — `result_unknown`, then reconcile.                           |
| TK-03 | User cancels a queued task               | verified | `packages/tasks/src/cancel.integration.test.ts` — immediate cancel with reason; dispatch gate refuses the row.              |
| TK-04 | User cancels a running task              | verified | `packages/tasks/src/cancel.integration.test.ts` — `cancel_requested`, sessions suspended, ack `cancelled`/`result_unknown`. |
| TK-05 | Late result from an old attempt          | verified | `packages/tasks/src/task.test.ts` keeps superseded attempts out of the terminal state.                                      |
| TK-06 | Executor claims success without evidence | verified | `packages/verification/src/verification.test.ts`.                                                                           |
| TK-07 | Subtask partially fails                  | verified | `packages/tasks/src/rollup.integration.test.ts` — waits on running children, enumerates partial, unknown outranks partial.  |
| TK-08 | Replaying a historical task              | verified | `packages/continuity/src/continuity.integration.test.ts` proves replay writes nothing.                                      |
| TK-09 | Task reaches its budget                  | verified | `packages/models/src/gateway.test.ts` refuses past the budget.                                                              |
| TK-10 | Task dependency cycle                    | verified | `packages/tasks/src/task.test.ts` (`assertAcyclic`).                                                                        |

## 44.4 Memory, archive and perception

| ID    | Scenario                                 | Status   | Evidence                                                                                                                              |
| ----- | ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| DT-01 | Device offline                           | verified | `packages/protocol/src/time.test.ts` + `perception.integration.test.ts` freshness, never "live".                                      |
| DT-02 | Two sources conflict                     | verified | `packages/observations/src/perception.integration.test.ts` keeps both with provenance.                                                |
| DT-03 | Work agent queries private region memory | verified | `packages/memories/src/memory.integration.test.ts` filters scope in the query.                                                        |
| DT-04 | User corrects a long-term preference     | verified | `packages/memories/src/memory.integration.test.ts` — new version, history retained.                                                   |
| DT-05 | Vector index fails                       | verified | `packages/memories/src/memory-index.integration.test.ts` — failing index degrades to scan; rebuild repairs it.                        |
| DT-06 | Query history vs current state           | verified | `perception.integration.test.ts` (twin) vs `memory.integration.test.ts` (archive).                                                    |
| DT-07 | Artifact download grant revoked          | verified | `packages/artifacts/src/artifacts.integration.test.ts` — revocation is immediate, per-artifact bulk revoke, expiry.                   |
| DT-08 | Memory deletion request                  | verified | `packages/memories/src/memory-index.integration.test.ts` — soft delete clears the index entry/pointer; stale entries never resurface. |

## 44.5 Nodes, front end and user control

| ID    | Scenario                                     | Status   | Evidence                                                                                                                                                                 |
| ----- | -------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ND-01 | Node reconnects                              | verified | `packages/nodes/src/reconnect.integration.test.ts` — replay deduped by client sequence, gaps recorded; `apps/node-agent/src/node-agent.test.ts` numbers buffered facts.  |
| ND-02 | Node replays an expired high-risk command    | verified | `apps/node-agent/src/node-agent.test.ts` refuses expired commands.                                                                                                       |
| ND-03 | Node identity revoked                        | verified | `packages/nodes/src/enrolment.integration.test.ts`.                                                                                                                      |
| UI-01 | Agent moves between regions                  | verified | `world-view.integration.test.ts` — in-transit presence link drawn, arrival clears it and moves the worker count.                                                         |
| UI-02 | WebSocket drops events, client reconnects    | verified | `apps/web/src/store.test.ts` — backoff, live only on projection, stale snapshot ignored, 4401 stops retrying.                                                            |
| UI-03 | Click any agent, chat and inspect            | verified | `scripts/agent-chat.e2e.mjs` — list view → agent panel → message classified and queued; `docs/evidence/agent-chat-1280x800.png`.                                         |
| UI-04 | Ordinary viewer receives no sensitive fields | verified | `world-view.integration.test.ts` redacts previews by clearance.                                                                                                          |
| UI-05 | Malicious region UI                          | verified | `regions/creator/src/creator.test.ts` refuses script-bearing specs; the host renderer has no `v-html`.                                                                   |
| UI-06 | Global pause under load                      | verified | `apps/server/src/load.integration.test.ts` — 60 concurrent starts refused while 40 reads and 20 stops succeed; cancel still runs.                                        |
| UI-07 | Mobile view and approval                     | verified | `scripts/mobile-approval.e2e.mjs` — Chromium 390×844 touch viewport: no horizontal overflow, ≥36px targets, approve by tap; `docs/evidence/mobile-approval-390x844.png`. |

## 44.6 High-risk actions and the vault

| ID    | Scenario                                 | Status   | Evidence                                                                                                                                                                              |
| ----- | ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-01 | Key about to enter a model request       | verified | `packages/vault/src/vault.integration.test.ts` — material never leaves the vault except through a grant; rows and events scanned for it.                                              |
| SC-02 | Parameters changed after approval        | verified | `high-risk-loop.integration.test.ts` refuses with `approval_changed`.                                                                                                                 |
| SC-03 | Same approval consumed twice             | verified | `high-risk-loop.integration.test.ts` refuses the second use.                                                                                                                          |
| SC-04 | Payment provider times out               | verified | `high-risk-loop.integration.test.ts` reconciles without a second charge.                                                                                                              |
| SC-05 | User revokes a SecretGrant               | verified | `packages/vault/src/vault.integration.test.ts`.                                                                                                                                       |
| SC-06 | Backups and logs inspected               | verified | Vault tests scan rows and events for material; `/srv/world-harness/deploy/dr-drill.sh` checks the dump for credential material.                                                       |
| SC-07 | Executor tries to approve itself         | verified | `high-risk-loop.integration.test.ts` + `packages/policies` refusal.                                                                                                                   |
| SC-08 | Disaster recovery with a pending payment | verified | `packages/continuity/src/continuity.integration.test.ts` (pending reconciliation survives import) + `high-risk-loop.integration.test.ts` (reconcile, never retry; payment simulated). |

## §28–42 conformance additions (2026-12-02 audit)

These are not §44 cases; they close requirements from the engineering chapters that the first
delivery left as structure without a runtime path. Each was absent or partial before the audit and
now has a repeatable test.

| Requirement                           | Closure                                                                                                                                                                                    | Evidence                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| §28.3 `packages/schemas`              | JSON Schemas for 14 public documents (incl. §37.1 AgentDefinition) + Ajv runtime validation                                                                                                | `packages/schemas/src/schemas.test.ts` (12)                                                               |
| §28.3 `packages/testing`              | Fixed clock, fault injector, fake region/node, synthetic fixtures                                                                                                                          | `packages/testing/src/fakes.test.ts` (6)                                                                  |
| §28.3 `apps/worker`                   | Outbox drain + node/approval/session sweeps, inline or standalone                                                                                                                          | `packages/kernel/src/worker.integration.test.ts` (2)                                                      |
| §29.2 API groups                      | `/models`, `/capabilities`, `/tools`, `/observations`, `/archive`, `/memories`, `/knowledge`, `/artifacts`, `/verifications`, `/policies`, `/nodes`, `/world/layout`, `/regions/templates` | `apps/server/src/read-api.integration.test.ts` (23)                                                       |
| §10.3/§29.3 region presence           | `POST /regions/{id}/enter` returns a short presence session; leave/revoke/capacity routes; `region.entered`/`region.left`/`region.session_revoked` written in the same transaction         | `apps/server/src/read-api.integration.test.ts` + `packages/regions/src/presence.integration.test.ts` (16) |
| §39.1 agent definitions               | Draft creation (version 0), immutable publish (version 1..n), list/detail; pause/resume control routes                                                                                     | `apps/server/src/read-api.integration.test.ts` + `packages/agents/src/definition-admin.ts`                |
| §39.3 task creation                   | Spec validation (completion criteria, explicit capabilities), region/catalogue checks, default budget, idempotency replay vs conflict, `task.proposed`/`task.queued` events                | `apps/server/src/read-api.integration.test.ts` + `packages/tasks/src/create.ts`                           |
| §39.4 approval re-read/revoke         | Detail route re-fetches the server preview; revoke closes open approvals with `approval.revoked`                                                                                           | `apps/server/src/read-api.integration.test.ts`                                                            |
| §39.5 observation freshness           | `?fresh=true` or `?fresh=false` filters on `observed_at + freshness_ttl_seconds`; response carries `fresh`/`fresh_until`                                                                   | `apps/server/src/read-api.integration.test.ts` + `packages/observations/src/perception.ts`                |
| §38 event catalogue                   | `ALL_KNOWN_EVENT_TYPES` includes all 15 families (agent/region/task/tool/approval/control/vault/node/model/observation/memory/knowledge/optimisation/feedback/verification), no duplicates | `packages/protocol/src/events.test.ts` (3)                                                                |
| §12.3/§29.3 task execution            | Admission refuses global stop, unmet dependencies, full regions and no idle worker; start/progress/complete/retry; agent released to idle                                                  | `apps/server/src/read-api.integration.test.ts` + `packages/tasks/src/execution.ts`                        |
| §30.5 region migration                | `requested → … → completed`, failure paths, one active run per region                                                                                                                      | `packages/regions/src/migration.integration.test.ts` (8)                                                  |
| §30.2 / §11.5 / §40.4 tool operations | Durable operation row, idempotency conflict, stage machine, reconcile                                                                                                                      | `apps/server/src/read-api.integration.test.ts` + `packages/capabilities/src/invoke.test.ts`               |
| §37.2 blueprint sections              | `runtime_requirements`, `data_policy`, `memory_policy`, `security_policy`, `test_plan`, `lifecycle_policy`, `approval_policy` are required and persisted                                   | `regions/creator/src/creator.test.ts` + schema tests                                                      |
| §37.7 PolicyDecision                  | Allow/deny rows written for approval requests/decisions and queryable                                                                                                                      | `apps/server/src/read-api.integration.test.ts`                                                            |
| §38.4/38.5 event families             | Model, observation, memory, knowledge, optimisation, feedback, verification, node, migration events                                                                                        | package integration suites + `read-api.integration.test.ts`                                               |
| §24.2 / §37.8 projection              | `as_of_event_id` alongside `as_of_sequence`; layout separated from projection                                                                                                              | `packages/ui-projection/src/world-view.ts` + `read-api.integration.test.ts`                               |
| §47.1 daily check                     | Outbox, nodes, regions, unknown tasks/ops, stale approvals, leases, spend; external checks reported `unknown`                                                                              | `apps/server/src/read-api.integration.test.ts`                                                            |
| §33.2 metrics                         | Task/approval/node/region/outbox/unknown-operation/event/spend snapshot from the same tables                                                                                               | `apps/server/src/read-api.integration.test.ts` + `packages/kernel/src/metrics.ts`                         |
| §33.3 alerts                          | Raise, open-dedupe, user-only acknowledgement, daily-check wiring, `open_alerts` metric                                                                                                    | `packages/kernel/src/alerts.integration.test.ts` (3) + `worker.integration.test.ts`                       |
| §47.10 global stop                    | `POST /control/stop` sets the world gate and suspends every active presence session in the same transaction; resume does not replay queued work                                            | `apps/server/src/read-api.integration.test.ts` + `packages/regions/src/presence.ts`                       |
| §50 declarative components            | Common properties and 12 semantic component types; binding/action/risk allow-lists; safe host rendering                                                                                    | `regions/creator/src/creator.test.ts` + `apps/web/src/components/UiSpecView.vue`                          |
| §51 data governance                   | Inventory by type/sensitivity, confirmed export with vault/auth/bytes excluded, lineage for memory/knowledge/artifact/observation/task                                                     | `apps/server/src/read-api.integration.test.ts` + `packages/kernel/src/data-governance.ts`                 |
| §52 final acceptance                  | §52.1–52.10 manual with automated/observed/not-run status                                                                                                                                  | `docs/final-acceptance.md`                                                                                |
| §11.4 / §43.7 / T-05 SSRF             | URL literal + DNS + redirect revalidation; news sources validated at registration                                                                                                          | `packages/net/src/net.test.ts` (20)                                                                       |
| §49 region directory                  | 21 built-in templates with roles, capabilities, prohibitions, acceptance                                                                                                                   | `packages/regions/src/templates.test.ts` (5)                                                              |
| §21/§29.4 node transport              | Enrol, heartbeat, command result, revoke; node agent uses the `/api/v1` paths                                                                                                              | `apps/server/src/read-api.integration.test.ts`                                                            |
| §23.3 tenant-scoped login             | A username that exists in multiple tenants requires the tenant; no first-match login                                                                                                       | `apps/server/src/api.integration.test.ts`                                                                 |

## External items that stay unverified

- Real payment provider, real service restart, real vendor credentials — the simulations say so on
  every receipt.
- Real Android device collection over ADB and the app channel — no device is attached; the
  simulated connector labels every payload.
- Real VM/microVM isolation for untrusted projects — `UnconfiguredIsolationProvider` refuses.
- Real vector database — the memory index port is implemented in-process (`InMemoryMemoryIndex`);
  no external vector service is deployed.
- Real RSS/news sources — the demo connector is synthetic and named accordingly.
- Physical handset behaviour — UI-07 is verified in an emulated 390×844 touch viewport in desktop
  Chromium, not on a phone; real touch hardware is not exercised here.
