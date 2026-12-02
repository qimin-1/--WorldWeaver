/**
 * Declarative UI specifications (§35.11 gate: 生成的 UI 不能执行任意主应用脚本).
 *
 * A region's UI is data, not code. The specification is a tree of a closed set of node kinds, and
 * the validator enforces that closure: unknown kinds, extra keys (a smuggled `script`, `onClick`,
 * `html` or `src`), non-https links, unknown actions, excessive depth or size are all refused.
 *
 * The client renders these nodes with its own components, so a generated region cannot reach the
 * main application's runtime, its storage or its session. That is the whole point: the alternative
 * — letting a generated region ship a bundle — would make every new region a code review of
 * arbitrary JavaScript.
 */

import { ProtocolError } from '@world-harness/protocol';

export const UI_NODE_KINDS = [
  'heading',
  'text',
  'stat',
  'badge',
  'list',
  'table',
  'link',
  'button',
  'section',
  // §50.2 built-in semantic components. They render from a published projection/authorised API
  // binding and never from region-supplied code.
  'status_card',
  'metric_chart',
  'task_list',
  'task_timeline',
  'agent_chat',
  'tool_lease_board',
  'artifact_list',
  'observation_feed',
  'memory_list',
  'approval_card',
  'provider_health',
  'region_designer',
] as const;

export type UiNodeKind = (typeof UI_NODE_KINDS)[number];

/** The twelve component types §50.2 requires the host to know. */
export const UI_SEMANTIC_COMPONENTS = [
  'status_card',
  'metric_chart',
  'task_list',
  'task_timeline',
  'agent_chat',
  'tool_lease_board',
  'artifact_list',
  'observation_feed',
  'memory_list',
  'approval_card',
  'provider_health',
  'region_designer',
] as const;

export const UI_ACTIONS = ['refresh', 'open_task', 'run_probe'] as const;

export type UiRisk = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';

/** A binding to a published projection or an authorised API; never an arbitrary URL. */
export interface UiDataBinding {
  readonly source: 'projection' | 'api';
  readonly path: string;
}

export interface UiComponentAction {
  readonly kind: (typeof UI_ACTIONS)[number];
  readonly ref?: string;
  readonly label?: string;
  readonly risk?: UiRisk;
}

export interface UiNode {
  readonly kind: UiNodeKind;
  /** Stable id for a component; required for semantic components, optional for primitives. */
  readonly component_id?: string;
  readonly text?: string;
  readonly label?: string;
  readonly title?: string;
  readonly value?: string;
  readonly level?: 1 | 2 | 3;
  readonly tone?: 'ok' | 'warn' | 'bad';
  readonly items?: readonly string[];
  readonly columns?: readonly string[];
  readonly rows?: readonly (readonly string[])[];
  readonly href?: string;
  readonly action?: { readonly kind: (typeof UI_ACTIONS)[number]; readonly ref?: string };
  readonly data_binding?: UiDataBinding;
  readonly permission?: string;
  readonly refresh?: {
    readonly interval_seconds?: number;
    readonly on_event?: boolean;
  };
  readonly empty_state?: string;
  readonly error_state?: string;
  readonly loading_state?: string;
  readonly stale_state?: string;
  readonly actions?: readonly UiComponentAction[];
  readonly children?: readonly UiNode[];
}

export interface UiSpec {
  readonly title: string;
  readonly nodes: readonly UiNode[];
}

const MAX_NODES = 200;
const MAX_DEPTH = 4;
const MAX_TEXT = 500;
const ALLOWED_KEYS = new Set([
  'kind',
  'component_id',
  'text',
  'label',
  'title',
  'value',
  'level',
  'tone',
  'items',
  'columns',
  'rows',
  'href',
  'action',
  'data_binding',
  'permission',
  'refresh',
  'empty_state',
  'error_state',
  'loading_state',
  'stale_state',
  'actions',
  'children',
]);

const COMPONENT_ID = /^[a-z][a-z0-9_.-]{2,63}$/;
const PERMISSION = /^[a-z][a-z0-9_.:-]{2,80}$/;
const BINDING_PATH = /^(projection\.[A-Za-z0-9_.-]{1,120}|api:\/[A-Za-z0-9_./-]{1,120})$/;
const RISKS: readonly UiRisk[] = ['R0', 'R1', 'R2', 'R3', 'R4'];
const SEMANTIC = new Set<string>(UI_SEMANTIC_COMPONENTS);

/**
 * Keys whose presence is a refusal, not just an unknown field.
 *
 * They are called out separately because "the validator ignored it" and "the validator refused it"
 * are different outcomes when the field is `script`.
 */
const FORBIDDEN_KEYS = new Set([
  'script',
  'javascript',
  'eval',
  'html',
  'innerHTML',
  'onClick',
  'onclick',
  'onmount',
  'src',
  'style',
  'import',
  'require',
]);

export function validateUiSpec(spec: unknown): readonly string[] {
  const problems: string[] = [];
  if (typeof spec !== 'object' || spec === null) return ['uiSpec must be an object'];

  const record = spec as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'title' && key !== 'nodes') problems.push(`uiSpec has an unknown key "${key}"`);
  }
  if (typeof record['title'] !== 'string' || record['title'].trim().length === 0) {
    problems.push('uiSpec.title is required');
  }
  if (!Array.isArray(record['nodes'])) return [...problems, 'uiSpec.nodes must be an array'];
  if (record['nodes'].length === 0) problems.push('uiSpec.nodes must not be empty');

  let count = 0;
  const walk = (node: unknown, depth: number, path: string): void => {
    if (depth > MAX_DEPTH) {
      problems.push(`${path}: nesting deeper than ${MAX_DEPTH} is not allowed`);
      return;
    }
    if (typeof node !== 'object' || node === null) {
      problems.push(`${path}: a node must be an object`);
      return;
    }
    count += 1;
    if (count > MAX_NODES) return;

    const item = node as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (FORBIDDEN_KEYS.has(key)) {
        problems.push(`${path}: field "${key}" is not allowed in a declarative UI`);
        continue;
      }
      if (!ALLOWED_KEYS.has(key)) problems.push(`${path}: unknown field "${key}"`);
    }

    const kind = item['kind'];
    if (typeof kind !== 'string' || !(UI_NODE_KINDS as readonly string[]).includes(kind)) {
      problems.push(`${path}: unknown node kind "${String(kind)}"`);
      return;
    }
    const semantic = SEMANTIC.has(kind);

    const componentId = item['component_id'];
    if (componentId !== undefined) {
      if (typeof componentId !== 'string' || !COMPONENT_ID.test(componentId)) {
        problems.push(`${path}.component_id must be lower-case dotted identifier`);
      }
    } else if (semantic) {
      problems.push(`${path}: a semantic component needs component_id`);
    }

    const binding = item['data_binding'];
    if (binding !== undefined) {
      if (typeof binding !== 'object' || binding === null) {
        problems.push(`${path}.data_binding must be an object`);
      } else {
        const b = binding as Record<string, unknown>;
        for (const key of Object.keys(b)) {
          if (key !== 'source' && key !== 'path') {
            problems.push(`${path}.data_binding: unknown field "${key}"`);
          }
        }
        if (b['source'] !== 'projection' && b['source'] !== 'api') {
          problems.push(`${path}.data_binding.source must be projection or api`);
        }
        if (typeof b['path'] !== 'string' || !BINDING_PATH.test(b['path'])) {
          problems.push(`${path}.data_binding.path must be projection.<path> or api:/<path>`);
        }
      }
    } else if (semantic) {
      problems.push(`${path}: a semantic component needs data_binding`);
    }

    if (semantic && (typeof item['title'] !== 'string' || item['title'].trim().length === 0)) {
      problems.push(`${path}: a semantic component needs a title`);
    }

    const permission = item['permission'];
    if (
      permission !== undefined &&
      (typeof permission !== 'string' || !PERMISSION.test(permission))
    ) {
      problems.push(`${path}.permission must be a permission identifier`);
    }

    const refresh = item['refresh'];
    if (refresh !== undefined) {
      if (typeof refresh !== 'object' || refresh === null) {
        problems.push(`${path}.refresh must be an object`);
      } else {
        const r = refresh as Record<string, unknown>;
        for (const key of Object.keys(r)) {
          if (key !== 'interval_seconds' && key !== 'on_event') {
            problems.push(`${path}.refresh: unknown field "${key}"`);
          }
        }
        if (r['interval_seconds'] !== undefined) {
          const seconds = r['interval_seconds'];
          if (
            typeof seconds !== 'number' ||
            !Number.isInteger(seconds) ||
            seconds < 1 ||
            seconds > 3600
          ) {
            problems.push(`${path}.refresh.interval_seconds must be an integer 1..3600`);
          }
        }
        if (r['on_event'] !== undefined && typeof r['on_event'] !== 'boolean') {
          problems.push(`${path}.refresh.on_event must be a boolean`);
        }
      }
    }

    for (const stateKey of [
      'empty_state',
      'error_state',
      'loading_state',
      'stale_state',
    ] as const) {
      const value = item[stateKey];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.length > 200) {
        problems.push(`${path}.${stateKey} must be a string of at most 200 characters`);
      }
    }

    const actions = item['actions'];
    if (actions !== undefined) {
      if (!Array.isArray(actions)) {
        problems.push(`${path}.actions must be an array`);
      } else if (actions.length > 8) {
        problems.push(`${path}.actions must contain at most 8 entries`);
      } else {
        actions.forEach((action, index) => {
          if (typeof action !== 'object' || action === null) {
            problems.push(`${path}.actions[${index}] must be an object`);
            return;
          }
          const a = action as Record<string, unknown>;
          for (const key of Object.keys(a)) {
            if (!['kind', 'ref', 'label', 'risk'].includes(key)) {
              problems.push(`${path}.actions[${index}]: unknown field "${key}"`);
            }
          }
          if (!(UI_ACTIONS as readonly string[]).includes(String(a['kind']))) {
            problems.push(`${path}.actions[${index}]: unknown action "${String(a['kind'])}"`);
          }
          if (a['risk'] !== undefined && !RISKS.includes(a['risk'] as UiRisk)) {
            problems.push(`${path}.actions[${index}].risk must be R0..R4`);
          }
          if (a['label'] !== undefined && typeof a['label'] !== 'string') {
            problems.push(`${path}.actions[${index}].label must be a string`);
          }
        });
      }
    } else if (semantic) {
      problems.push(`${path}: a semantic component needs an actions array (may be empty)`);
    }

    if (semantic && item['children'] !== undefined) {
      problems.push(`${path}: a semantic component may not contain child nodes`);
    }

    for (const textKey of ['text', 'label', 'title', 'value'] as const) {
      const value = item[textKey];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        problems.push(`${path}.${textKey} must be a string`);
      } else if (value.length > MAX_TEXT) {
        problems.push(`${path}.${textKey} is longer than ${MAX_TEXT} characters`);
      }
    }

    if (kind === 'link') {
      const href = item['href'];
      if (typeof href !== 'string' || !/^https:\/\//.test(href)) {
        problems.push(`${path}: link href must be an absolute https URL`);
      }
    }

    if (kind === 'button') {
      const action = item['action'] as Record<string, unknown> | undefined;
      if (action === undefined || typeof action !== 'object') {
        problems.push(`${path}: button needs an action`);
      } else {
        const actionKind = action['kind'];
        if (
          typeof actionKind !== 'string' ||
          !(UI_ACTIONS as readonly string[]).includes(actionKind)
        ) {
          problems.push(`${path}: unknown action "${String(actionKind)}"`);
        }
        for (const key of Object.keys(action)) {
          if (key !== 'kind' && key !== 'ref')
            problems.push(`${path}.action: unknown field "${key}"`);
        }
      }
    }

    if (kind === 'table') {
      const columns = item['columns'];
      const rows = item['rows'];
      if (!Array.isArray(columns) || columns.some((column) => typeof column !== 'string')) {
        problems.push(`${path}: table columns must be strings`);
      }
      if (!Array.isArray(rows)) {
        problems.push(`${path}: table rows must be an array`);
      } else if (Array.isArray(columns)) {
        rows.forEach((row, index) => {
          if (!Array.isArray(row) || row.length !== columns.length) {
            problems.push(`${path}.rows[${index}] must have ${columns.length} cells`);
          }
        });
      }
    }

    const children = item['children'];
    if (children !== undefined) {
      if (!Array.isArray(children)) {
        problems.push(`${path}.children must be an array`);
      } else {
        children.forEach((child, index) => walk(child, depth + 1, `${path}.children[${index}]`));
      }
    }
  };

  (record['nodes'] as unknown[]).forEach((node, index) => walk(node, 0, `nodes[${index}]`));
  if (count > MAX_NODES) problems.push(`uiSpec has more than ${MAX_NODES} nodes`);

  return problems;
}

/** Convenience for callers that need to fail loudly. */
export function assertValidUiSpec(spec: unknown): asserts spec is UiSpec {
  const problems = validateUiSpec(spec);
  if (problems.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', 'uiSpec rejected', { details: { problems } });
  }
}
