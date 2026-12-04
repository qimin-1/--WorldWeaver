import { describe, expect, it } from 'vitest';

import { nextCreatedAtCursor, parsePage } from './pagination.js';

describe('created-at keyset pagination (§29.1)', () => {
  it('round-trips an opaque cursor', () => {
    const cursor = nextCreatedAtCursor({ id: 'task-2', createdAt: new Date('2026-01-01Z') }, true)!;
    const page = parsePage('1', cursor);
    expect(page.limit).toBe(1);
    expect(page.cursor?.id).toBe('task-2');
    expect(page.cursor?.created_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('caps page size and refuses malformed cursors and limits', () => {
    expect(parsePage('10000', undefined).limit).toBe(200);
    expect(() => parsePage('0', undefined)).toThrowError();
    expect(() => parsePage('1', 'not-a-cursor')).toThrowError();
  });
});
