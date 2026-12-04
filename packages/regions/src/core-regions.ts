/**
 * Core region instances created by the cold-start seed (WH-SPEC-001 §35.4–§35.11, §49).
 *
 * Templates are the directory; this module maps every *current* template to the instance slug the
 * seed should create. Three templates already have hand-written operational instances, so they keep
 * their existing slugs; the rest use the template id. That keeps the seed idempotent and makes the
 * world map show the core regions instead of only the three original demo buildings.
 */

import { CURRENT_REGION_TEMPLATES } from './templates.js';

export type CoreRegionKind = 'service' | 'device' | 'virtual';

export interface CoreRegionSeed {
  readonly templateId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly kind: CoreRegionKind;
}

const INSTANCE_SLUGS: Readonly<Record<string, string>> = {
  'coding-workspace': 'coding-primary',
  'server-management': 'server-prod',
  phone: 'phone-main',
};

const KINDS: Readonly<Record<string, CoreRegionKind>> = {
  'central-management': 'service',
  'environmental-perception': 'virtual',
  'runtime-perception': 'virtual',
  archive: 'virtual',
  'knowledge-base': 'virtual',
  'memory-management': 'virtual',
  vault: 'service',
  'task-hall': 'service',
  'approval-communication': 'virtual',
  'coding-workspace': 'service',
  'server-management': 'service',
  phone: 'device',
  'open-source-discovery': 'virtual',
  'region-creator': 'virtual',
  'isolated-sandbox': 'virtual',
  replica: 'virtual',
  'review-optimization': 'virtual',
};

export const CORE_REGION_SEEDS: readonly CoreRegionSeed[] = CURRENT_REGION_TEMPLATES.map(
  (template) => ({
    templateId: template.template_id,
    slug: INSTANCE_SLUGS[template.template_id] ?? template.template_id,
    displayName: template.name,
    kind: KINDS[template.template_id] ?? 'service',
  }),
);
