/**
 * Standalone coordination worker (WH-SPEC-001 §28.3).
 *
 * Run this instead of the server's inline loop when the deployment separates the control plane
 * from background coordination:
 *
 *   WH_WORKER_INLINE=false node apps/worker/dist/main.js
 *
 * It drains the outbox to stdout as JSON lines and performs the node/approval/session sweeps. The
 * sink is intentionally simple; a deployment that needs a message bus supplies its own sink in
 * code rather than opening an unvalidated webhook URL from configuration.
 */

import { Pool } from 'pg';

import { createDb } from '@world-harness/events';
import { jsonLineSink, loadConfig, startWorkerLoop } from '@world-harness/kernel';

export async function main(): Promise<void> {
  const config = loadConfig();

  const pool = new Pool({
    host: config.database.host,
    port: config.database.port,
    database: config.database.database,
    user: config.database.user,
    password: config.database.password,
    max: Math.min(config.database.poolMax, 10),
  });
  const db = createDb(pool);

  const loop = startWorkerLoop({
    db,
    pool,
    sink: jsonLineSink((line) => process.stdout.write(`${line}\n`)),
    intervalMs: config.worker.intervalMs,
    artifactDir: config.artifacts.localDir,
    defaultTaskBudgetMinor: config.models.defaultTaskBudgetMinor,
    onTick: (report) => {
      const totals = report.tenants.reduce(
        (accumulator, tenant) => ({
          offline_nodes: accumulator.offline_nodes + tenant.offline_nodes.length,
          expired_approvals: accumulator.expired_approvals + tenant.expired_approvals.length,
          expired_sessions: accumulator.expired_sessions + tenant.expired_sessions,
          schedules_fired: accumulator.schedules_fired + tenant.schedules_fired,
          schedules_created: accumulator.schedules_created + tenant.schedules_created,
        }),
        {
          offline_nodes: 0,
          expired_approvals: 0,
          expired_sessions: 0,
          schedules_fired: 0,
          schedules_created: 0,
        },
      );
      process.stdout.write(
        `${JSON.stringify({ worker_tick: report.ran_at, outbox: report.outbox, ...totals })}\n`,
      );
    },
    onError: (err) => {
      process.stderr.write(
        `worker tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    },
  });

  process.stdout.write(
    `${JSON.stringify({ worker: 'started', interval_ms: config.worker.intervalMs })}\n`,
  );

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      loop.stop();
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

  await pool.end();
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('apps/worker/dist/main.js') ||
    process.argv[1].endsWith('apps/worker/src/main.ts') ||
    process.argv[1].endsWith('worker/dist/main.js'));

if (isEntryPoint) {
  main().catch((err: unknown) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
