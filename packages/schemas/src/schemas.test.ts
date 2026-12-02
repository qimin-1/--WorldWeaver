/**
 * Contract tests for the published JSON Schemas (WH-SPEC-001 §7.2, §37, §48.1 WP-00-04).
 *
 * Each document is exercised in three directions:
 *   1. a minimal valid document passes;
 *   2. a missing required field fails and names the field;
 *   3. an invalid enum / timestamp fails rather than being coerced.
 *
 * The fixtures are synthetic. No credential-shaped value appears here (§43.8).
 */

import { describe, expect, it } from 'vitest';

import { ProtocolError } from '@world-harness/protocol';

import {
  assertDocument,
  schemaFor,
  schemaNames,
  validateDocument,
  type AgentDefinitionDocument,
  type ApprovalDocument,
  type CapabilityDocument,
  type MemoryRecordDocument,
  type PolicyDecisionDocument,
  type RegionBlueprintDocument,
  type RegionMigrationDocument,
  type UIProjectionDocument,
  type WorldLayoutDocument,
} from './index.js';

const NOW = '2026-12-02T10:00:00.000Z';

const agentDefinition: AgentDefinitionDocument = {
  id: 'agent-def-1',
  tenant_id: 'tenant-1',
  slug: 'audit-worker',
  display_name: '审计工作员',
  version: 1,
  role: 'worker',
  status: 'active',
  model_policy: { profile_ref: 'dev-profile', allowed_fallbacks: ['backup-profile'] },
  region_access: [{ region_ref: 'region-1', access: 'task_only' }],
  memory_policy: { read_scopes: ['task'], write_scope: 'task', max_context_items: 20 },
  budget_policy: { max_model_cost: 100, max_steps: 10, max_active_tasks: 1 },
};

const blueprint: RegionBlueprintDocument = {
  blueprint_id: 'bp-1',
  tenant_id: 'tenant-1',
  version: 1,
  kind: 'service',
  objective: 'Summarise a synthetic public feed for an operator dashboard.',
  runtime_requirements: {
    required: { os: 'linux', arch: 'x86_64', network: 'deny', memory_mb: 512, disk_mb: 1024 },
    optional: { gpu: false },
    node_ids: ['node-1'],
  },
  roles: [{ name: 'observer', purpose: 'Reads the feed and reports changes.' }],
  capabilities: ['feed.items.read.v1'],
  capacity: { max_workers: 1, max_observers: 2, max_running_tasks: 1 },
  data_policy: {
    inputs: ['synthetic fixtures'],
    outputs: [],
    retention_days: 7,
    sensitivity: 'internal',
  },
  memory_policy: { scopes: ['region:feed'], retention: '30d', approval_required: true },
  security_policy: { default_network: 'deny', secrets: 'none', isolation: 'process' },
  ui_proposal: { title: 'Feed', components: [{ type: 'StatusCard' }] },
  test_plan: {
    contract: ['contract:feed.items.read.v1'],
    fault: ['fault:timeout:feed.items.read.v1'],
    security: ['security:no-write'],
    recovery: ['recovery:restart'],
  },
  lifecycle_policy: {
    rollout_steps: ['canary', 'activate'],
    exit_steps: ['drain', 'stop'],
    data_handling: 'delete derived fixtures',
  },
  approval_policy: { activation: 'human_required', retirement: 'human_required' },
};

const capability: CapabilityDocument = {
  capability_id: 'cap-1',
  name: 'server.metrics.read',
  version: 1,
  description: 'Read CPU and memory counters from one node.',
  input_schema_ref: 'schema:server-metrics-read-input:1',
  output_schema_ref: 'schema:server-metrics:1',
  side_effects: false,
  read_only: true,
  risk: 'R1',
  idempotency: { required: false, key_fields: [], supports_result_query: false },
  concurrency: { lease_mode: 'shared', max_parallel: 8 },
  execution: {
    async: false,
    timeout_seconds: 15,
    cancel_supported: false,
    unknown_result_policy: 'reconcile_before_retry',
  },
  security: {
    data_sensitivity: 'internal',
    approval: 'none',
    allowed_secret_scopes: [],
  },
  verification: { required_evidence: [] },
};

const approval: ApprovalDocument = {
  approval_id: 'approval-1',
  tenant_id: 'tenant-1',
  task_id: 'task-1',
  attempt_id: 'attempt-1',
  capability: 'payment.recharge.execute.v1',
  risk: 'R3',
  proposal_hash: `sha256:${'a'.repeat(64)}`,
  preview: { amount: 50, currency: 'CNY' },
  policy_version: 3,
  status: 'awaiting_user',
  requested_by: 'agent-1',
  approved_by: null,
  created_at: NOW,
  expires_at: NOW,
  consumed_at: null,
  revoke_reason: null,
};

const decision: PolicyDecisionDocument = {
  decision_id: 'decision-1',
  tenant_id: 'tenant-1',
  principal_id: 'agent-1',
  action: 'tool.invoke',
  resource_type: 'capability',
  resource_id: 'cap-1',
  context_summary: { risk: 'R1', region: 'region-1' },
  policy_version: 2,
  decision: 'deny',
  reason: 'capability not in the task allow-list',
  duration_ms: 3.25,
  trace_id: 'trace-1',
  occurred_at: NOW,
};

const projection: UIProjectionDocument = {
  projection_version: 1,
  as_of_sequence: 93822,
  as_of_event_id: 'event-93822',
  generated_at: NOW,
  viewer_principal: 'user-1',
  world: { regions: [], agents: [], links: [] },
  permissions: { can_open_approval: true },
};

const memory: MemoryRecordDocument = {
  memory_id: 'memory-1',
  tenant_id: 'tenant-1',
  scope: 'task',
  owner_id: 'task-1',
  kind: 'episodic',
  content: 'The upstream feed rejected the second page with HTTP 429.',
  source_refs: ['task:task-1'],
  created_by: 'agent-1',
  confidence: 0.8,
  sensitivity: 'internal',
  status: 'active',
  version: 1,
  valid_from: NOW,
};

const migration: RegionMigrationDocument = {
  migration_id: 'migration-1',
  tenant_id: 'tenant-1',
  region_id: 'region-1',
  from_node_id: 'node-1',
  to_node_id: 'node-2',
  stage: 'snapshotting',
  plan: {
    maintenance_window: '2026-12-03T02:00:00Z/2026-12-03T03:00:00Z',
    data_plan: 'snapshot, transfer, verify counts, then cut over',
    read_only_during_transfer: true,
  },
  requested_by: 'user-1',
  reason: 'hardware maintenance',
  requested_at: NOW,
};

const layout: WorldLayoutDocument = {
  tenant_id: 'tenant-1',
  principal_id: 'user-1',
  layout_version: 1,
  regions: [{ region_id: 'region-1', x: 10, y: 20 }],
  viewport: { zoom: 1, center_x: 0, center_y: 0 },
  updated_at: NOW,
};

describe('published schemas', () => {
  it('registers every document and exposes it for the API', () => {
    expect(schemaNames()).toEqual(
      expect.arrayContaining([
        'EventEnvelope',
        'AgentDefinition',
        'RegionBlueprint',
        'Capability',
        'PresenceSession',
        'Approval',
        'Verification',
        'PolicyDecision',
        'UIProjection',
        'MemoryRecord',
        'Observation',
        'NodeHeartbeat',
        'RegionMigration',
        'WorldLayout',
      ]),
    );
    expect(schemaFor('RegionBlueprint')).toMatchObject({ type: 'object' });
  });

  it('accepts a complete blueprint, capability, approval, decision and projection', () => {
    for (const [name, document] of [
      ['AgentDefinition', agentDefinition],
      ['RegionBlueprint', blueprint],
      ['Capability', capability],
      ['Approval', approval],
      ['PolicyDecision', decision],
      ['UIProjection', projection],
      ['MemoryRecord', memory],
      ['RegionMigration', migration],
      ['WorldLayout', layout],
    ] as const) {
      const result = validateDocument(name, document);
      expect(result.problems, `${name}: ${result.problems.join('; ')}`).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it('rejects an agent definition without its memory policy', () => {
    const { memory_policy: _memoryPolicy, ...withoutMemory } = agentDefinition;
    const result = validateDocument('AgentDefinition', withoutMemory);
    expect(result.valid).toBe(false);
    expect(result.problems.some((problem) => problem.includes('memory_policy'))).toBe(true);
  });

  it('rejects a blueprint without its required governance sections', () => {
    const { test_plan: _testPlan, ...withoutTestPlan } = blueprint;
    const result = validateDocument('RegionBlueprint', withoutTestPlan);
    expect(result.valid).toBe(false);
    expect(result.problems.some((problem) => problem.includes('test_plan'))).toBe(true);
  });

  it('rejects a test plan that only says "tests passed"', () => {
    const result = validateDocument('RegionBlueprint', {
      ...blueprint,
      test_plan: { contract: ['tests passed'], fault: [], security: [], recovery: [] },
    });
    expect(result.valid).toBe(false);
    expect(result.problems.some((problem) => problem.includes('fault'))).toBe(true);
  });

  it('rejects an unknown risk level instead of coercing it', () => {
    const result = validateDocument('Capability', { ...capability, risk: 'high' });
    expect(result.valid).toBe(false);
    expect(result.problems.some((problem) => problem.includes('risk'))).toBe(true);
  });

  it('rejects a timestamp without a timezone', () => {
    const result = validateDocument('Approval', { ...approval, created_at: '2026-12-02 10:00' });
    expect(result.valid).toBe(false);
    expect(result.problems.some((problem) => problem.includes('created_at'))).toBe(true);
  });

  it('rejects an approval status outside the state machine', () => {
    const result = validateDocument('Approval', { ...approval, status: 'pending' });
    expect(result.valid).toBe(false);
  });

  it('assertDocument throws the standard validation envelope with named problems', () => {
    try {
      assertDocument('RegionMigration', { ...migration, stage: 'copying' });
      throw new Error('expected assertDocument to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      const protocol = err as ProtocolError;
      expect(protocol.code).toBe('VALIDATION_FAILED');
      expect(protocol.details).toMatchObject({ schema: 'RegionMigration' });
    }
  });

  it('rejects a migration stage outside §30.5', () => {
    expect(validateDocument('RegionMigration', migration).valid).toBe(true);
    expect(validateDocument('RegionMigration', { ...migration, stage: 'copying' }).valid).toBe(
      false,
    );
  });

  it('rejects a decision that is neither allow nor deny', () => {
    expect(validateDocument('PolicyDecision', { ...decision, decision: 'maybe' }).valid).toBe(
      false,
    );
  });

  it('rejects a layout entry without coordinates', () => {
    const result = validateDocument('WorldLayout', {
      ...layout,
      regions: [{ region_id: 'region-1' }],
    });
    expect(result.valid).toBe(false);
  });
});
