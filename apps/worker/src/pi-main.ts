/**
 * Standalone Pi worker entry point (WH-SPEC-001 §35.7, §48.8).
 *
 * This process owns only the Pi capability and its central operation rows. It is intentionally
 * separate from the centre process and its full secret set; use a minimal environment as documented.
 */

import { Pool } from 'pg';
import { createDb } from '@world-harness/events';
import {
  DatabasePiOperationStore,
  OfficialPiClient,
  PiCodeProvider,
  resolveCurrentPiTaskAttempt,
} from '@world-harness/region-coding';
import { loadPiWorkerConfig, loadPiWorkerDatabaseConfig } from './pi-config.js';
import { PiTaskWorker } from './pi-worker.js';

export async function main(): Promise<void> {
  const config = loadPiWorkerConfig();
  if (config === null) throw new Error('WH_PI_WORKER_ENABLED=true is required for the Pi worker');
  const database = loadPiWorkerDatabaseConfig();
  const pool = new Pool({
    host: database.host,
    port: database.port,
    database: database.database,
    user: database.user,
    password: database.password,
    max: database.poolMax,
  });
  const db = createDb(pool);
  const store = new DatabasePiOperationStore(db, config.tenantId);
  const provider = new PiCodeProvider({
    allowedRoot: config.allowedRoot,
    store,
    expectedVersion: '1.7.0',
    resolveTaskAttempt: resolveCurrentPiTaskAttempt(db, config.tenantId),
    createClient: ({ cwd, sessionId }) =>
      new OfficialPiClient({
        cliPath: config.cliPath,
        cwd,
        sessionId,
        agentDir: config.agentDir,
        sessionDir: config.sessionDir,
        model: config.model,
      }),
  });
  await provider.recover();
  const worker = new PiTaskWorker({
    db,
    tenantId: config.tenantId,
    provider,
    allowedRoot: config.allowedRoot,
  });
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void worker
      .tick()
      .catch((error) => {
        process.stderr.write(
          `pi worker tick failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      })
      .finally(() => {
        running = false;
      });
  }, config.pollIntervalMs);
  const stop = (): void => {
    clearInterval(timer);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(
    `${JSON.stringify({ pi_worker: 'started', tenant_id: config.tenantId, poll_interval_ms: config.pollIntervalMs })}\n`,
  );
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await pool.end();
}

const isEntryPoint = process.argv[1]?.endsWith('apps/worker/dist/pi-main.js') ?? false;
if (isEntryPoint)
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
