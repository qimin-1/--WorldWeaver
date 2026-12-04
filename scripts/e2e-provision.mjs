#!/usr/bin/env node
/** Temporary synthetic-account fixture for deployed-browser checks. No real external action. */

import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { hashPassword } from '../packages/identity/dist/password.js';

const username = process.env.E2E_USERNAME;
const password = process.env.E2E_PASSWORD;
if (!username || !password) throw new Error('E2E_USERNAME and E2E_PASSWORD are required');

const pool = new Pool({
  host: '127.0.0.1',
  database: 'world_harness',
  user: process.env.WH_DB_OWNER_USER ?? process.env.WH_DB_USER ?? 'wh_owner',
  password: process.env.WH_DB_OWNER_PASSWORD ?? process.env.WH_DB_PASSWORD,
});

try {
  if (process.argv[2] === 'cleanup') {
    const ids = (process.env.E2E_IDS ?? '').split(':');
    if (ids.length !== 4 || ids.some((id) => id.length === 0)) {
      throw new Error('E2E_IDS must contain user:task:attempt:approval');
    }
    const [userId, taskId, attemptId, approvalId] = ids;
    const discoveryName = process.env.E2E_DISCOVERY_NAME;
    const tenantQuery = '(select tenant_id from users where id=$1)';
    if (discoveryName) {
      await pool.query(
        `delete from replica_reports where tenant_id=${tenantQuery} and spec_id in (select id from replica_specs where proposal_id in (select id from project_proposals where query_id in (select id from discovery_queries where name=$2)))`,
        [userId, discoveryName],
      );
      await pool.query(
        `delete from replica_specs where tenant_id=${tenantQuery} and proposal_id in (select id from project_proposals where query_id in (select id from discovery_queries where name=$2))`,
        [userId, discoveryName],
      );
      await pool.query(
        'delete from project_proposals where tenant_id=(select tenant_id from users where id=$1) and query_id in (select id from discovery_queries where name=$2)',
        [userId, discoveryName],
      );
      await pool.query(
        'delete from discovery_search_runs where tenant_id=(select tenant_id from users where id=$1) and query_id in (select id from discovery_queries where name=$2)',
        [userId, discoveryName],
      );
      await pool.query(
        'delete from discovery_candidates where tenant_id=(select tenant_id from users where id=$1) and query_id in (select id from discovery_queries where name=$2)',
        [userId, discoveryName],
      );
      await pool.query(
        'delete from discovery_queries where tenant_id=(select tenant_id from users where id=$1) and name=$2',
        [userId, discoveryName],
      );
    }
    await pool.query(
      "delete from region_deployments where tenant_id=(select tenant_id from users where id=$1) and region_id in (select id from regions where slug in (select slug from region_blueprints where created_by=('user:'||$1)))",
      [userId],
    );
    await pool.query(
      "delete from region_versions where tenant_id=(select tenant_id from users where id=$1) and region_id in (select id from regions where slug in (select slug from region_blueprints where created_by=('user:'||$1)))",
      [userId],
    );
    await pool.query(
      "delete from regions where tenant_id=(select tenant_id from users where id=$1) and slug in (select slug from region_blueprints where created_by=('user:'||$1))",
      [userId],
    );
    await pool.query(
      "delete from sandbox_runs where tenant_id=(select tenant_id from users where id=$1) and package_id in (select id from region_packages where blueprint_id in (select id from region_blueprints where created_by=('user:'||$1)))",
      [userId],
    );
    await pool.query(
      "delete from region_packages where tenant_id=(select tenant_id from users where id=$1) and blueprint_id in (select id from region_blueprints where created_by=('user:'||$1))",
      [userId],
    );
    await pool.query(
      "delete from region_blueprints where tenant_id=(select tenant_id from users where id=$1) and created_by=('user:'||$1)",
      [userId],
    );
    await pool.query('delete from approvals where id=$1', [approvalId]);
    await pool.query('delete from task_attempts where id=$1', [attemptId]);
    await pool.query('delete from tasks where id=$1', [taskId]);
    await pool.query("delete from task_inbox where body->>'from'=$1", [userId]);
    await pool.query('delete from users where id=$1', [userId]);
    console.log('temporary fixture removed');
  } else {
    const [tenant] = (await pool.query('select id from tenants order by created_at limit 1')).rows;
    if (!tenant) throw new Error('no tenant');
    const userId = randomUUID();
    const taskId = randomUUID();
    const attemptId = randomUUID();
    const approvalId = randomUUID();
    await pool.query(
      'insert into users(id,tenant_id,username,password_hash,display_name,role,second_factor_enabled,status) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        userId,
        tenant.id,
        username,
        await hashPassword(password),
        'E2E temporary',
        'owner',
        false,
        'active',
      ],
    );
    await pool.query(
      'insert into tasks(id,tenant_id,title,goal,created_by,spec,status,priority,current_attempt_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [
        taskId,
        tenant.id,
        'E2E synthetic approval',
        'no external action',
        userId,
        {},
        'awaiting_approval',
        2,
        attemptId,
      ],
    );
    await pool.query(
      'insert into task_attempts(id,tenant_id,task_id,attempt_no,status,started_at) values($1,$2,$3,$4,$5,now())',
      [attemptId, tenant.id, taskId, 1, 'running'],
    );
    await pool.query(
      "insert into approvals(id,tenant_id,task_id,task_attempt_id,capability_name,risk,proposal_hash,preview,policy_version,status,requested_by,expires_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '15 minutes')",
      [
        approvalId,
        tenant.id,
        taskId,
        attemptId,
        'server.service.restart.v1',
        'R3',
        `sha256:${createHash('sha256').update('e2e').digest('hex')}`,
        { service: 'synthetic-e2e-no-restart' },
        1,
        'awaiting_user',
        'agent:e2e-sim',
      ],
    );
    console.log([userId, taskId, attemptId, approvalId].join(':'));
  }
} finally {
  await pool.end();
}
