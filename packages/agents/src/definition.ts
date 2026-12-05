/**
 * Agent definition and lifecycle (WH-SPEC-001 §8).
 *
 * Three separations this module encodes, because the spec treats each as load-bearing:
 *
 *  1. **Identity vs engine (§3.2)**: `AgentDefinition` describes who an agent IS — role,
 *     duties, permissions, memory scope. It never names a vendor. A `ModelProfile` reference
 *     says which engine currently serves it, and swapping that changes nothing else.
 *  2. **Definition version pinning (§8.1)**: a running task references a concrete definition
 *     version, so editing an agent mid-task cannot mutate the role underneath it. That is why
 *     the version is part of the instance, not a lookup through the mutable definition.
 *  3. **Liveness vs progress (§8.3)**: a heartbeat proves the process exists; it does not
 *     prove work is happening. `last_progress_at` is tracked separately precisely so the UI
 *     can show "possibly stalled" instead of "running" forever.
 */

import { ProtocolError } from '@world-harness/protocol';

/**
 * Role catalogue (§8.2). These are default templates; adding a role is a permission and
 * tool-policy change, not a new prompt (§8.2 last paragraph).
 */
export const AGENT_ROLES = [
  'general_manager',
  'region_manager',
  'worker',
  'npc',
  'observer',
  'verifier',
  'archivist',
  'region_creator',
  'optimizer',
] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

/** Lifecycle statuses (§8.3), exactly as the state machine defines them. */
export const AGENT_STATUSES = [
  'draft',
  'active',
  'sleeping',
  'activating',
  'idle',
  'queued',
  'reasoning',
  'waiting_tool',
  'executing',
  'verifying',
  'waiting_approval',
  'waiting_input',
  'blocked',
  'paused',
  'failed',
  'terminated',
  'archived',
] as const;

export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** Legal transitions. Anything not listed is a protocol violation, not a judgement call. */
const TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  draft: ['active', 'archived'],
  active: ['idle', 'sleeping', 'paused', 'terminated', 'failed'],
  sleeping: ['activating', 'archived', 'terminated'],
  activating: ['idle', 'failed', 'sleeping'],
  idle: ['queued', 'sleeping', 'paused', 'terminated', 'failed'],
  queued: ['reasoning', 'idle', 'paused', 'terminated', 'failed', 'blocked'],
  reasoning: [
    'waiting_tool',
    'waiting_approval',
    'waiting_input',
    'verifying',
    'idle',
    'failed',
    'paused',
    'blocked',
  ],
  waiting_tool: ['executing', 'reasoning', 'failed', 'paused', 'blocked'],
  executing: ['reasoning', 'verifying', 'failed', 'paused', 'blocked'],
  verifying: ['idle', 'reasoning', 'failed', 'paused'],
  waiting_approval: ['reasoning', 'idle', 'paused', 'terminated'],
  waiting_input: ['reasoning', 'idle', 'paused', 'terminated'],
  blocked: ['queued', 'idle', 'paused', 'terminated', 'failed'],
  paused: ['idle', 'queued', 'terminated', 'archived'],
  failed: ['activating', 'archived', 'terminated'],
  terminated: ['archived'],
  archived: [],
};

export function canTransition(from: AgentStatus, to: AgentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Assert a status transition is legal.
 *
 * The refusal is a protocol error, not a thrown string: the control plane turns it into a
 * conflict response and the current state is preserved (§30.1 "非法迁移返回冲突并保留当前状态").
 */
export function assertTransition(from: AgentStatus, to: AgentStatus): void {
  if (!canTransition(from, to)) {
    throw new ProtocolError('VALIDATION_FAILED', `illegal agent transition ${from} → ${to}`, {
      details: { from, to, allowed: TRANSITIONS[from] },
    });
  }
}

/**
 * The legal route from one status to another, `from` excluded and `to` included.
 *
 * The machine lists neighbours, not destinations, and several are two hops apart (`reasoning`
 * reaches `executing` only through `waiting_tool`). A caller that must land on a status walks the
 * route one transition at a time; writing the row directly instead is how an instance ends up in
 * a status the machine says it cannot reach. Empty when the two are equal or no route exists.
 */
export function transitionPath(from: AgentStatus, to: AgentStatus): readonly AgentStatus[] {
  if (from === to) return [];
  const previous = new Map<AgentStatus, AgentStatus>([[from, from]]);
  const queue: AgentStatus[] = [from];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    for (const next of TRANSITIONS[current]) {
      if (previous.has(next)) continue;
      previous.set(next, current);
      if (next === to) {
        const path: AgentStatus[] = [];
        for (let node = to; node !== from; node = previous.get(node) ?? from) {
          path.unshift(node);
        }
        return path;
      }
      queue.push(next);
    }
  }
  return [];
}

/** The definition payload, matching the §37.1 JSON Schema fields. */
export interface AgentDefinitionPayload {
  readonly display_name: string;
  readonly role: AgentRole;
  readonly model_policy: {
    readonly profile_ref: string;
    readonly allowed_fallbacks?: readonly string[];
  };
  readonly region_access?: readonly {
    readonly region_ref: string;
    readonly access: 'deny' | 'observe' | 'task_only' | 'manage';
  }[];
  readonly memory_policy: {
    readonly read_scopes: readonly string[];
    readonly write_scope: string;
    readonly max_context_items?: number;
  };
  readonly budget_policy: {
    readonly max_model_cost?: number;
    readonly max_steps?: number;
    readonly max_active_tasks?: number;
  };
  readonly trigger_policy?: Record<string, unknown>;
  readonly persona_artifact_ref?: string | null;
}

/**
 * Validate a definition payload before it is published.
 *
 * The role/permission coupling is validated here rather than trusted from the editor: the
 * spec is explicit that a role exists by virtue of its permissions, so a definition that
 * grants a worker cross-region management is rejected outright (§8.2, §49.1 acceptance).
 */
export function validateDefinition(payload: AgentDefinitionPayload): void {
  if (!AGENT_ROLES.includes(payload.role)) {
    throw new ProtocolError('VALIDATION_FAILED', `unknown role ${String(payload.role)}`);
  }
  if (payload.display_name.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'display_name must not be empty');
  }
  if (payload.model_policy.profile_ref.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'model_policy.profile_ref is required');
  }
  if (payload.memory_policy.write_scope.trim().length === 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'memory_policy.write_scope is required');
  }

  // Role-specific hard limits (§8.2 table). These are the enforcements that a prompt cannot
  // provide, so they live here and in the policy engine — never in the persona text.
  const manageRegions = (payload.region_access ?? []).filter((entry) => entry.access === 'manage');
  if (payload.role === 'worker' || payload.role === 'npc') {
    if (manageRegions.length > 0) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        `role ${payload.role} may not hold 'manage' access to any region`,
        { details: { offending_regions: manageRegions.map((r) => r.region_ref) } },
      );
    }
  }

  if (payload.role === 'worker' && payload.memory_policy.read_scopes.includes('global')) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'a worker may not read global memory by default (§16.2)',
    );
  }

  if (payload.role === 'observer' && payload.memory_policy.write_scope !== 'task') {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'an observer writes only task memory; it is a read-only role (§49.2)',
    );
  }

  const budget = payload.budget_policy;
  if (budget.max_model_cost !== undefined && budget.max_model_cost < 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'budget_policy.max_model_cost must be >= 0');
  }
  if (budget.max_steps !== undefined && budget.max_steps < 1) {
    throw new ProtocolError('VALIDATION_FAILED', 'budget_policy.max_steps must be >= 1');
  }
}

// ---------------------------------------------------------------------------
// Inbox message classification (§8.5)
// ---------------------------------------------------------------------------

export const INBOX_KINDS = [
  'query',
  'suggestion',
  'change_request',
  'control',
  'new_task',
] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

/**
 * How a user message is handled, which is the part users notice:
 *
 *   query          — answered from current state, does not alter the task;
 *   suggestion     — written to the task inbox, acted on at a safe step boundary;
 *   change_request — becomes a task revision (new version), not a mid-flight mutation;
 *   control        — pause/resume/cancel/revoke, handled by the control plane immediately;
 *   new_task       — a separate task, never folded into the running one.
 *
 * The classification is a *hint* the agent proposes; the control plane validates it. That
 * split matters because a message that looks like a query but asks for extra permissions
 * must still trigger a fresh authorisation (§8.5: 用户聊天不能自动扩大权限).
 */
export interface InboxMessage {
  readonly kind: InboxKind;
  readonly body: string;
  /** True when the message implies new tools/regions/data; forces re-authorisation. */
  readonly requiresNewAuthority: boolean;
}

/** A conservative classifier: default to the least invasive interpretation. */
export function classifyInboxMessage(body: string, explicitKind?: InboxKind): InboxMessage {
  if (explicitKind !== undefined) {
    return { kind: explicitKind, body, requiresNewAuthority: impliesNewAuthority(body) };
  }
  return { kind: inferKind(body), body, requiresNewAuthority: impliesNewAuthority(body) };
}

function inferKind(body: string): InboxKind {
  const text = body.toLowerCase();
  if (/\b(pause|stop|cancel|revoke|halt|resume)\b/.test(text) || /暂停|取消|停止|撤销/.test(body)) {
    return 'control';
  }
  if (
    /^(why|what|how|when|where|which|status|show|list)\b/.test(text) ||
    /为什么|是什么|状态|进度/.test(body)
  ) {
    return 'query';
  }
  if (/\b(change|instead|update the|modify|adjust)\b/.test(text) || /改成|改为|调整/.test(body)) {
    return 'change_request';
  }
  if (/\b(new task|another task|separately)\b/.test(text) || /新任务|另外做/.test(body)) {
    return 'new_task';
  }
  return 'suggestion';
}

/**
 * Detect a message that would need authority the task does not have.
 *
 * This is a cheap lexical signal, NOT the security boundary — the policy engine re-checks
 * every actual tool call (§4.2). Its value is that the user gets told immediately that the
 * request needs new authorisation, instead of watching the agent fail later.
 */
function impliesNewAuthority(body: string): boolean {
  return (
    /\b(access|permission|credential|api key|secret|vault|admin|root)\b/i.test(body) ||
    /权限|密钥|密码|凭据|管理员/.test(body) ||
    /\b(other region|another region|all regions|every region)\b/i.test(body) ||
    /其他区域|所有区域/.test(body)
  );
}
