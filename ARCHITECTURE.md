# Architecture

World Harness is a model-agnostic runtime for AI worlds. This document is the
map a contributor needs: what the layers are, which way dependencies point, and
where a change belongs. It does not restate the README's feature list or its
acceptance matrix.

## The shape

```
apps/            entry points — server, worker, console, web, node-agent
packages/        the domain: one package per concern
regions/         region templates — one directory per world domain
deploy/          migration gates, backup/restore drill, provisioning
scripts/         end-to-end suites and operator helpers
```

Three layers, and the dependency arrow only ever points downward:

```
apps/*  →  packages/*  →  regions/*
```

- **`apps/*`** compose packages into a running process. They may import
  packages; nothing in `packages/` may import from `apps/`.
- **`packages/*`** own their types, their ports and their invariants. A package
  declares an explicit public surface and does not reach into another package's
  internals. No circular imports between packages.
- **`regions/*`** are world domains (coding, news, discovery, optimisation,
  creator, devices, quant, commerce, media, server-management, replica). A
  region is a self-contained slice; it does not import another region.

An adapter (a PostgreSQL repository, an SSH client, an HTTP client) implements a
port owned by the domain. It may depend on the domain's types. It must not make
business decisions — that stays in the domain layer.

## Why packages instead of a layered folder tree

The concern boundary is the thing that survives change, not the folder. Splitting
by concern (`identity`, `events`, `tasks`, `policies`, `vault`, `net`, …) means a
new capability is a new package plus a registration, rather than a new case in a
central file. That keeps two contributors — or two parallel agents — from
colliding in the same file, which is the failure mode a monolith produces
immediately.

## The event layer

State changes are recorded as events. Two properties matter and both have been
the source of real bugs:

- **`events.sequence` is per aggregate.** It cannot be used as a snapshot
  watermark — `max(sequence)` over a table says nothing about global ordering.
  A separate `events.global_seq` identity column with a `(tenant, global_seq)`
  index is what anything global must read.
- **The outbox is the only path to delivery.** A consumer that reads events
  outside the outbox will miss the delivery bookkeeping and will double-process
  on retry.

## Failure and recovery

- A task that is cancelled while running does not simply stop: it is marked
  `cancel_requested`, the session is suspended, and the acknowledgement is
  either `cancelled` or `result_unknown`. A high-risk execution path additionally
  passes `assertDispatchable` after consuming its approval.
- Node liveness uses heartbeats with no model call. A crashed node is detected by
  a missed heartbeat, not by a probe that costs tokens.
- The event stream has a recovery path for a seeded stream head: a reconnecting
  client is deduplicated by its client-side sequence and the gap is recorded.

## Where things run

| Process           | Responsibility                                                        |
| ----------------- | --------------------------------------------------------------------- |
| `apps/server`     | the HTTP surface and the control plane                                |
| `apps/worker`     | outbox delivery, retention sweeps, the standalone Pi code-task worker |
| `apps/console`    | the served front end (3D operator console, Three.js)                  |
| `apps/web`        | the earlier 2D console, kept as a reference                           |
| `apps/node-agent` | the agent a machine runs to join the world as a node                  |

The worker runs inline by default; `WH_WORKER_INLINE=false` gives it its own
process. Both modes must behave identically, which is why outbox tests exercise
the inline path and the standalone path through the same interface.

## Data

PostgreSQL is the fact layer. Roles are separated: an owner role that cannot
create databases, a migrator role, and a read-only role. Migrations are ordered
files applied by name; an applied migration is never edited, only superseded.

Schema is defined once, in Drizzle, and `schemas` supplies the JSON Schemas plus
runtime validation for the payloads that cross a boundary. A payload that cannot
be validated is rejected at the edge, not deep inside a handler.

## Extension seams

- **New region** — `regions/<name>/`, registered through the region template
  directory. No other region is edited.
- **New package** — `packages/<name>/` with its own `package.json`, an
  `index.ts` public surface, and no import from `apps/`.
- **New HTTP route** — added to the owning package's router.
- **New model provider** — a connection plus a capability declaration. The
  gateway resolves candidates by the _requested_ model, not by the route's
  default; getting that backwards sends a request to a provider that does not
  host the model.

## What is deliberately not here

- **No vendor lock-in in the kernel.** Model connection is configuration; the
  kernel knows providers only through the capability registry.
- **No hand-maintained inventory.** Facts about the machine come from scanning,
  not from a checked-in list that goes stale.
- **No silent fallback.** A degraded path reports that it degraded; an error
  that is swallowed is an error that never gets fixed.
