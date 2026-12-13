# Contributing to World Harness

This is a TypeScript monorepo (pnpm workspaces) implementing the AI-world runtime
described in `README.md`. Before changing anything, read the README's directory
map and the acceptance matrix — both record what is currently proven, and a
change that silently invalidates a matrix row is a regression.

## Prerequisites

| Item       | Version          | Notes                                                          |
| ---------- | ---------------- | -------------------------------------------------------------- |
| Node.js    | 24.19.0 or newer | pinned in `.node-version`; `engines.node` requires `>=24.19.0` |
| pnpm       | 11.7.0           | declared as `packageManager`; `corepack enable` then `pnpm -v` |
| PostgreSQL | 18.6             | 16+ probably works but is untested                             |

You do **not** need a populated database to run the unit tests — they use fakes
from `packages/testing`. A real database is only needed for the migration gate
and the end-to-end suites.

## Setup

```bash
corepack enable
pnpm install
cp .env.example .env        # fill in what the command you plan to run needs
```

Every environment key is documented in `.env.example`. Configuration is read
only inside the config module — no other file may call `process.env` directly.
A pull request that adds a `process.env` read outside the config module is
rejected: it breaks the single-source-of-truth rule the runtime relies on.

## The one command that matters

```bash
pnpm check
```

That runs, in order: `typecheck` → `lint` (`--max-warnings 0`) → `format:check` →
the unit test suite → `build`. All five must pass. This is the same gate CI runs,
so a green local `pnpm check` means CI will not surprise you.

Individual steps:

```bash
pnpm typecheck          # tsc -b
pnpm lint               # eslint, zero warnings allowed
pnpm format:check       # prettier
pnpm test:unit          # vitest
pnpm build              # tsc -b && console build
pnpm test               # full suite through scripts/test-full.mjs
```

## Changing the database schema

Migrations are ordered files applied by name. Two rules:

1. Never edit an already-applied migration. Add a new incremental one.
2. Run the clean-migration gate before opening the PR:

```bash
bash deploy/verify-clean-migrate.sh
```

It creates an empty database, applies every migration in order, asserts the
expected table/index/constraint counts, and confirms that re-running is
rejected. A migration that cannot survive that is not ready.

## Adding a capability

The runtime is organised so that capabilities are additive slices rather than
edits to a central switchboard:

- A new **region** goes in `regions/<name>/` and is registered through the
  region template directory. Do not edit another region to accommodate it.
- A new **package** goes in `packages/<name>/` with its own `package.json`, an
  explicit public surface (`index.ts`), and no import from `apps/`.
- A new **HTTP route** belongs to the owning package's router. Do not add a case
  to a catch-all dispatcher.

The dependency direction is: `apps/*` → `packages/*` → `regions/*`. A package
must never import from an app, and a region must never import another region.

## Tests

- Business logic needs a unit test. A bug fix needs a regression test that fails
  before the fix and passes after.
- Use the fakes in `packages/testing` (fixed clock, fault injection,
  `FakeRegion`, `FakeNode`) rather than reaching for a real database, a real
  network call or a real credential.
- End-to-end suites live in `scripts/*.e2e.mjs` and need a running server plus a
  browser; they are not part of `pnpm check` because they require infrastructure.
- No test may depend on the author's machine, an absolute local path or an
  environment variable that is not in `.env.example`.

## Commit and PR conventions

- Conventional Commit prefixes: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`,
  `chore:`.
- One logical change per commit and per pull request. A large architectural
  change starts as an issue.
- If your change alters behaviour recorded in the README acceptance matrix,
  update the matrix in the same PR and say so in the description.

## Security and privacy

Never commit credentials, real hostnames, real public IPs, personal paths or
deployment records. Tests and documentation use documentation ranges
(`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) and `example.com`.

Report a vulnerability privately, not in a public issue — see
[SECURITY.md](SECURITY.md).

## License

Contributions are accepted under the MIT license (see [LICENSE](LICENSE)).
