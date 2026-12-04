/**
 * Built-in region directory (WH-SPEC-001 §49).
 *
 * The assertions are about the directory as a contract: 21 templates, unique ids, no template
 * without capabilities or roles, and the risky templates carry explicit prohibitions.
 */

import { describe, expect, it } from 'vitest';

import {
  CURRENT_REGION_TEMPLATES,
  RETAINED_REGION_TEMPLATES,
  findRegionTemplate,
  validateRegionTemplates,
  REGION_TEMPLATES,
} from './templates.js';

describe('built-in region templates (§49)', () => {
  it('contains all 21 templates from the specification', () => {
    expect(REGION_TEMPLATES).toHaveLength(21);
    expect(REGION_TEMPLATES.map((template) => template.template_id)).toEqual(
      expect.arrayContaining([
        'central-management',
        'environmental-perception',
        'runtime-perception',
        'archive',
        'knowledge-base',
        'memory-management',
        'vault',
        'task-hall',
        'approval-communication',
        'coding-workspace',
        'server-management',
        'phone',
        'news',
        'open-source-discovery',
        'region-creator',
        'isolated-sandbox',
        'replica',
        'review-optimization',
        'quant-research',
        'commerce',
        'media-editing',
      ]),
    );
  });

  it('passes its own validation', () => {
    expect(validateRegionTemplates()).toEqual([]);
  });

  it('gives every template a capability, a role and an acceptance statement', () => {
    for (const template of REGION_TEMPLATES) {
      expect(template.capabilities.length, template.template_id).toBeGreaterThan(0);
      expect(template.roles.length, template.template_id).toBeGreaterThan(0);
      expect(template.acceptance.trim().length, template.template_id).toBeGreaterThan(0);
    }
  });

  it('keeps the high-risk templates explicitly prohibited from the dangerous action', () => {
    const vault = findRegionTemplate('vault');
    expect(vault?.forbidden.join(' ')).toContain('原文');
    const management = findRegionTemplate('central-management');
    expect(management?.forbidden.join(' ')).toContain('业务执行工具');
    const server = findRegionTemplate('server-management');
    expect(server?.forbidden.join(' ')).toContain('无审批重启');
  });

  it('keeps historical out-of-scope templates retained without presenting them as current', () => {
    expect(CURRENT_REGION_TEMPLATES).toHaveLength(17);
    expect(RETAINED_REGION_TEMPLATES.map((template) => template.template_id)).toEqual([
      'news',
      'quant-research',
      'commerce',
      'media-editing',
    ]);
    expect(findRegionTemplate('coding-workspace')?.objective).toContain('Pi 样板');
    expect(findRegionTemplate('phone')?.objective).toContain('通用节点协议');
  });

  it('rejects a duplicate id', () => {
    const duplicate = [REGION_TEMPLATES[0]!, REGION_TEMPLATES[0]!];
    expect(validateRegionTemplates(duplicate)).toEqual(
      expect.arrayContaining([expect.stringContaining('duplicate')]),
    );
  });
});
