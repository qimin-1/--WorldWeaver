#!/usr/bin/env node
/**
 * Full test gate (WH-SPEC-001 §31.3, §17.4).
 *
 * PostgreSQL integration tests are the contract here: a run without
 * WH_TEST_DATABASE_URL would silently skip them and still print a green
 * Vitest summary. This wrapper refuses to start in that state, so `pnpm
 * check` cannot report a false all-green result.
 *
 * `pnpm test:unit` is the explicit no-database command for quick local
 * iteration. `pnpm test` means the full gate and must run every test.
 */

import { spawn } from 'node:child_process';

const url = process.env.WH_TEST_DATABASE_URL;
if (typeof url !== 'string' || url.trim().length === 0) {
  console.error(
    'WH_TEST_DATABASE_URL is required for the full test gate. Run the migration against a dedicated test database, or use `pnpm test:unit` for the explicit unit-only command.',
  );
  process.exit(2);
}

const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
  stdio: 'inherit',
  env: process.env,
});

child.on('error', (error) => {
  console.error(`failed to start vitest: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal !== null) {
    console.error(`vitest terminated by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
