/**
 * Alert lifecycle against real PostgreSQL (WH-SPEC-001 §33.3).
 *
 * Holds the two rules that matter: an open condition is deduplicated rather than duplicated every
 * tick, and an agent cannot acknowledge an alert about its own behaviour.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';

import {
  acknowledgeAlert,
  countOpenAlerts,
  listAlerts,
  raiseAlert,
  raiseAlertsForDailyCheck,
} from './alerts.js';
import type { DailyCheckReport } from './maintenance.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('operational alerts (§33.3)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
  });

  afterAll(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    if (tenantId !== undefined) await cleanTenant(db, tenantId);
    tenantId = newId();
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: `alerts-${tenantId.slice(-8)}`,
      displayName: 'alert test',
      status: 'active',
    });
  });

  it('raises once and suppresses an open duplicate', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'warning',
        category: 'daily_check.nodes_offline',
        summary: 'two nodes offline',
        evidenceRef: 'check:nodes_offline',
      }),
    );
    expect(first.created).toBe(true);
    expect(first.alert.severity).toBe('warning');

    const second = await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'warning',
        category: 'daily_check.nodes_offline',
        summary: 'two nodes offline',
      }),
    );
    expect(second.created).toBe(false);
    expect(second.alert.alert_id).toBe(first.alert.alert_id);
    expect(await countOpenAlerts(db, tenantId)).toBe(1);
  });

  it('treats a change in the reported count as the same condition', async () => {
    const first = await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'warning',
        category: 'daily_check.outbox_backlog',
        summary: 'unpublished outbox rows (1)',
        evidenceRef: 'check:outbox_backlog',
      }),
    );
    expect(first.created).toBe(true);

    // Production had exactly this: the backlog moved from 1 to 9, the summary changed, and the
    // dedupe compared summaries — so the same condition became a second open alert, and each
    // alert became its own inspector task.
    const second = await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'warning',
        category: 'daily_check.outbox_backlog',
        summary: 'unpublished outbox rows (9)',
        evidenceRef: 'check:outbox_backlog',
      }),
    );
    expect(second.created).toBe(false);
    expect(second.alert.alert_id).toBe(first.alert.alert_id);
    expect(await countOpenAlerts(db, tenantId)).toBe(1);
  });

  it('refuses an agent acknowledgement and accepts a user acknowledgement', async () => {
    const raised = await withTransaction(pool, async (_tx, client) =>
      raiseAlert(createTx(client), {
        tenantId,
        severity: 'critical',
        category: 'security.suspected_key_leak',
        summary: 'synthetic security drill',
      }),
    );

    await expect(
      withTransaction(pool, async (_tx, client) =>
        acknowledgeAlert(createTx(client), tenantId, raised.alert.alert_id, 'agent:optimiser'),
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    const acknowledged = await withTransaction(pool, async (_tx, client) =>
      acknowledgeAlert(createTx(client), tenantId, raised.alert.alert_id, 'user:owner'),
    );
    expect(acknowledged).toBe(true);
    expect(await countOpenAlerts(db, tenantId)).toBe(0);

    const open = await listAlerts(db, tenantId, { openOnly: true });
    expect(open).toHaveLength(0);
    const all = await listAlerts(db, tenantId);
    expect(all[0]).toMatchObject({ acknowledged_by: 'user:owner' });
  });

  it('turns daily-check warnings into deduplicated alerts', async () => {
    const report: DailyCheckReport = {
      tenant_id: tenantId,
      generated_at: new Date().toISOString(),
      checks: [
        {
          name: 'nodes_offline',
          status: 'warn',
          detail: 'enrolled nodes offline',
          value: 2,
        },
        {
          name: 'outbox_backlog',
          status: 'warn',
          detail: 'unpublished outbox rows',
          value: 5,
        },
        { name: 'projection_lag', status: 'ok', detail: 'on demand' },
        { name: 'database_backup', status: 'unknown', detail: 'external' },
      ],
      summary: { ok: 1, warn: 2, unknown: 1 },
    };

    const first = await withTransaction(pool, async (_tx, client) =>
      raiseAlertsForDailyCheck(createTx(client), tenantId, report),
    );
    expect(first).toEqual({ created: 2, existing: 0 });

    const second = await withTransaction(pool, async (_tx, client) =>
      raiseAlertsForDailyCheck(createTx(client), tenantId, report),
    );
    expect(second).toEqual({ created: 0, existing: 2 });

    const alerts = await listAlerts(db, tenantId, { openOnly: true });
    expect(alerts.map((alert) => alert.category)).toEqual(
      expect.arrayContaining(['daily_check.nodes_offline', 'daily_check.outbox_backlog']),
    );
  });
});
