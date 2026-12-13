/** Validated capability registration and built-in catalogue seed (§11.1). */

import { and, eq, sql } from 'drizzle-orm';

import { tables, type Db, type Tx } from '@world-harness/events';
import { newId } from '@world-harness/protocol';

import { validateCapability, type CapabilityDefinition } from './capability.js';
import type { CapabilityView } from './catalog.js';

function row(definition: CapabilityDefinition, tenantId: string, id = newId()) {
  return {
    id,
    tenantId,
    name: definition.name,
    major: definition.version,
    description: definition.description,
    inputSchemaRef: definition.input_schema_ref,
    outputSchemaRef: definition.output_schema_ref,
    readOnly: definition.read_only,
    sideEffects: definition.side_effects,
    riskLevel: definition.risk,
    approval: definition.approval,
    leaseMode: definition.lease_mode,
    asyncExecution: definition.async,
    cancelSupported: definition.cancel_supported,
    supportsResultQuery: definition.supports_result_query,
    unknownResultPolicy: definition.unknown_result_policy,
    maxSensitivity: definition.max_sensitivity,
    timeoutSeconds: definition.timeout_seconds,
  };
}

export async function registerCapability(
  db: Db | Tx,
  tenantId: string,
  definition: CapabilityDefinition,
): Promise<CapabilityView> {
  validateCapability(definition);
  const values = row(definition, tenantId);
  await db
    .insert(tables.capabilities)
    .values(values)
    .onConflictDoUpdate({
      target: [tables.capabilities.tenantId, tables.capabilities.name, tables.capabilities.major],
      set: {
        description: values.description,
        inputSchemaRef: values.inputSchemaRef,
        outputSchemaRef: values.outputSchemaRef,
        readOnly: values.readOnly,
        sideEffects: values.sideEffects,
        riskLevel: values.riskLevel,
        approval: values.approval,
        leaseMode: values.leaseMode,
        asyncExecution: values.asyncExecution,
        cancelSupported: values.cancelSupported,
        supportsResultQuery: values.supportsResultQuery,
        unknownResultPolicy: values.unknownResultPolicy,
        maxSensitivity: values.maxSensitivity,
        timeoutSeconds: values.timeoutSeconds,
        updatedAt: new Date(),
        version: sql`${tables.capabilities.version} + 1`,
      },
    });
  const [saved] = await db
    .select()
    .from(tables.capabilities)
    .where(
      and(
        eq(tables.capabilities.tenantId, tenantId),
        eq(tables.capabilities.name, definition.name),
        eq(tables.capabilities.major, definition.version),
      ),
    )
    .limit(1);
  if (saved === undefined) throw new Error('registered capability could not be read back');
  return {
    capability_id: saved.id,
    name: saved.name,
    version: saved.major,
    description: saved.description,
    input_schema_ref: saved.inputSchemaRef,
    output_schema_ref: saved.outputSchemaRef,
    read_only: saved.readOnly,
    side_effects: saved.sideEffects,
    risk: saved.riskLevel,
    approval: saved.approval,
    lease_mode: saved.leaseMode,
    async: saved.asyncExecution,
    cancel_supported: saved.cancelSupported,
    supports_result_query: saved.supportsResultQuery,
    unknown_result_policy: saved.unknownResultPolicy,
    max_sensitivity: saved.maxSensitivity,
    timeout_seconds: saved.timeoutSeconds,
  };
}

const read = (
  name: string,
  description: string,
  maxSensitivity: CapabilityDefinition['max_sensitivity'] = 'internal',
): CapabilityDefinition => ({
  name,
  version: 1,
  description,
  input_schema_ref: `schema:${name}:input:1`,
  output_schema_ref: `schema:${name}:output:1`,
  read_only: true,
  side_effects: false,
  risk: maxSensitivity === 'public' ? 'R0' : 'R1',
  approval: 'none',
  lease_mode: 'shared',
  async: false,
  cancel_supported: true,
  supports_result_query: true,
  unknown_result_policy: 'query_then_retry',
  timeout_seconds: 30,
  max_sensitivity: maxSensitivity,
});

export const BUILTIN_CAPABILITIES: readonly CapabilityDefinition[] = [
  read('code.repository.inspect.v1', 'Inspect an authorised repository', 'internal'),
  // A manager writes completion criteria from this text. Naming the fields the provider actually
  // returns is what keeps a criterion satisfiable; "resource metrics" alone invites a standard no
  // tool can meet.
  read(
    'server.metrics.read.v1',
    'Read server resource metrics. One entry per node: node_id, hostname, status, online, ' +
      'observed_at, age_seconds, cpu_percent, memory_used_bytes, memory_total_bytes, ' +
      'disk_used_percent, disk_total_bytes, disk_available_bytes, load_avg. A node that has never ' +
      'reported has observed_at null and every numeric field null.',
    'internal',
  ),
  read(
    'server.service.status.v1',
    'Read an allow-listed service state. Returns unit, active_state, sub_state and active (a ' +
      'boolean).',
    'internal',
  ),
  read(
    'server.logs.read.v1',
    'Read bounded allow-listed service logs. Returns unit, lines (bounded), truncated and since.',
    'private',
  ),
  read(
    'device.state.read.v1',
    'Read authorised device state. One entry per connected phone: device_id (ADB serial), model, ' +
      'manufacturer, android_version, online, state, battery_percent, battery_status, ' +
      'battery_temperature_c, thermal_max_c, memory_used_bytes, memory_total_bytes, ' +
      'storage_used_bytes, storage_total_bytes, storage_available_bytes, observed_at. A value the ' +
      'device does not expose is null.',
    'private',
  ),
  read('shop.order.read.v1', 'Read authorised shop orders', 'private'),
  read('shop.product.read.v1', 'Read authorised shop products', 'internal'),
  {
    ...read('code.task.execute.v1', 'Execute a bounded coding task'),
    read_only: false,
    side_effects: true,
    risk: 'R2',
    approval: 'policy',
    lease_mode: 'resource_exclusive',
    resource_key_template: 'workspace:{workspace_id}',
    async: true,
    supports_result_query: true,
    unknown_result_policy: 'reconcile_before_retry',
    timeout_seconds: 3600,
  },
  {
    ...read('server.service.restart.v1', 'Restart an explicitly authorised service'),
    read_only: false,
    side_effects: true,
    risk: 'R3',
    approval: 'human_required',
    lease_mode: 'resource_exclusive',
    resource_key_template: 'node:{node_id}:service:{service_name}',
    async: true,
    unknown_result_policy: 'reconcile_before_retry',
    timeout_seconds: 120,
  },
  read('payment.recharge.prepare.v1', 'Prepare a masked recharge preview', 'private'),
  {
    ...read('payment.recharge.execute.v1', 'Execute an approved recharge', 'sensitive'),
    read_only: false,
    side_effects: true,
    risk: 'R3',
    approval: 'human_required',
    lease_mode: 'resource_exclusive',
    resource_key_template: 'account:{account_id}',
    async: true,
    unknown_result_policy: 'reconcile_before_retry',
    timeout_seconds: 120,
  },

  // --- The centre's own reads and records ---------------------------------------------
  //
  // A capability is offered to an agent only when it is both implemented and registered (§11.3).
  // These are the ones the centre can genuinely perform against its own tables, so they are
  // declared here and implemented in the server's executor registry. Anything a template names
  // that is NOT in this list is deliberately absent: a tool nobody can run is worse than no tool,
  // because the model would be told it exists and then be refused.
  read(
    'archive.search.v1',
    'Search the immutable event archive. Returns events (global_seq, event_id, event_type, ' +
      'aggregate_type, aggregate_id, sequence, occurred_at, source, subject, sensitivity, data, ' +
      'task_id) and next_cursor. Filter by aggregate_type, aggregate_id, event_type or task_id. ' +
      'Events above the caller sensitivity are never returned.',
    'internal',
  ),
  read(
    'metrics.analyze.v1',
    'Analyse operational metrics over a window. Returns window, tasks (total, by_status, ' +
      'succeeded, failed, result_unknown, cancelled), retries, lease_conflicts, ' +
      'spent_model_minor, feedback, failure_rate, plus tool_operations_by_status, ' +
      'model_calls and unknown_priced_calls.',
    'internal',
  ),
  read(
    'observation.read.v1',
    'Read recorded observations and the digital twin of a subject. Returns observations ' +
      '(observation_id, connector_id, subject_type, subject_id, observation_type, occurred_at, ' +
      'observed_at, fresh, fresh_until, clock_suspect, quality_flags, normalized_data) and, when ' +
      'a subject_id is given, twin (state, conflicts, stale, last_observed_at).',
    'internal',
  ),
  {
    ...read(
      'observation.write.v1',
      'Record one observation from a connector. Returns observation_id, outcome (inserted or ' +
        'merged), dedup_key and clock_suspect. A repeated delivery updates the existing record ' +
        'instead of creating a second one.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['connector_id', 'external_id'],
  },
  {
    ...read(
      'digital_twin.update.v1',
      'Merge one source’s claims into a subject’s digital twin. Returns state, conflicts ' +
        '(field, claimed, existing, source, at), stale and last_observed_at. A field another ' +
        'source claimed differently is recorded as a conflict, never silently overwritten.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['subject_type', 'subject_id', 'source_id'],
  },
  {
    ...read(
      'action_candidate.create.v1',
      'Record an action candidate for a subject. Returns candidate_id and outcome (created or ' +
        'updated). A candidate that is already open is updated with more evidence rather than ' +
        'duplicated.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['subject_type', 'subject_id', 'kind'],
  },
  {
    ...read(
      'notification.send.v1',
      'Send a notification to a user principal. Returns notification_id, recipient_principal_id, ' +
        'kind, delivered_at and suppressed_reason (null when delivered). A message inside the ' +
        'recipient’s quiet hours is stored but not delivered, and says so.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['recipient_principal_id', 'kind'],
  },
  {
    ...read(
      'quiet_hours.manage.v1',
      'Read or set the quiet hours of a user principal. Returns recipient_principal_id, ' +
        'quiet_hours_start, quiet_hours_end, timezone and updated. Omit start and end to read; ' +
        'give both (0-23) to set, or both null to clear.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['recipient_principal_id'],
  },
  {
    ...read(
      'optimization.propose.v1',
      'Raise an optimisation proposal for human approval. Returns proposal_id, status (proposed), ' +
        'area, root_cause, regression_test and rollback. The proposal never applies itself and ' +
        'can never be approved by the principal that raised it.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R2',
    approval: 'policy',
    lease_mode: 'shared',
  },
  {
    ...read(
      'replay.create.v1',
      'Create a replay request for a task or an event range, so the same inputs can be run ' +
        'again and compared. Returns replay_id, scope, status (requested), requested_at and the ' +
        'reference the replay reads from.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['task_id', 'from_global_seq', 'to_global_seq'],
  },
  {
    ...read(
      'regression.test.run.v1',
      'Record a regression test run against a proposal. Returns run_id, proposal_id, test_name, ' +
        'verdict (pass, fail or inconclusive) and recorded_at. The run is a record, not an ' +
        'execution: the region states what it replayed and what came back.',
      'internal',
    ),
    read_only: false,
    side_effects: true,
    risk: 'R1',
    approval: 'none',
    lease_mode: 'shared',
    idempotency_key_fields: ['proposal_id', 'test_name'],
  },
];

export async function seedBuiltinCapabilities(db: Db | Tx, tenantId: string): Promise<number> {
  for (const definition of BUILTIN_CAPABILITIES) {
    validateCapability(definition);
    const values = row(definition, tenantId);
    await db
      .insert(tables.capabilities)
      .values(values)
      // The built-in catalogue follows this file: a description improved in code must reach a
      // tenant whose row was seeded by an older build, or the manager keeps reading old text.
      .onConflictDoUpdate({
        target: [tables.capabilities.tenantId, tables.capabilities.name, tables.capabilities.major],
        set: { description: values.description, updatedAt: new Date() },
      });
  }
  return BUILTIN_CAPABILITIES.length;
}
