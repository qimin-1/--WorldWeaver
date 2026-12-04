import { describe, expect, it } from 'vitest';

import { CORE_REGION_SEEDS } from './core-regions.js';
import { CURRENT_REGION_TEMPLATES } from './templates.js';

describe('core region seeds (§35.4–§35.11, §49)', () => {
  it('creates exactly one instance for every current template', () => {
    expect(CORE_REGION_SEEDS).toHaveLength(CURRENT_REGION_TEMPLATES.length);
    expect(new Set(CORE_REGION_SEEDS.map((seed) => seed.templateId)).size).toBe(
      CURRENT_REGION_TEMPLATES.length,
    );
    expect(new Set(CORE_REGION_SEEDS.map((seed) => seed.slug)).size).toBe(
      CURRENT_REGION_TEMPLATES.length,
    );
  });

  it('keeps the three operational instance slugs stable', () => {
    expect(CORE_REGION_SEEDS).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ templateId: 'coding-workspace', slug: 'coding-primary' }),
        expect.objectContaining({ templateId: 'server-management', slug: 'server-prod' }),
        expect.objectContaining({ templateId: 'phone', slug: 'phone-main', kind: 'device' }),
      ]),
    );
  });
});
