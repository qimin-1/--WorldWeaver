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
] as const;

export type UiNodeKind = (typeof UI_NODE_KINDS)[number];

export const UI_ACTIONS = ['refresh', 'open_task', 'run_probe'] as const;

export interface UiNode {
  readonly kind: UiNodeKind;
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
  'children',
]);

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
