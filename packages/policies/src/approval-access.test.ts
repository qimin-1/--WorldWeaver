import { describe, expect, it } from 'vitest';

import { assertApprovalAccess, canAccessApproval } from './approval-access.js';

describe('approval access (§39.4)', () => {
  it('denies observers every approval', () => {
    expect(canAccessApproval('observer', 'R0')).toBe(false);
    expect(canAccessApproval('observer', 'R3')).toBe(false);
  });

  it('allows operators only R0 through R2', () => {
    expect(canAccessApproval('operator', 'R0')).toBe(true);
    expect(canAccessApproval('operator', 'R2')).toBe(true);
    expect(canAccessApproval('operator', 'R3')).toBe(false);
    expect(canAccessApproval('operator', 'R4')).toBe(false);
  });

  it('allows an owner R3 but not an automatic R4 path', () => {
    expect(canAccessApproval('owner', 'R3')).toBe(true);
    expect(canAccessApproval('owner', 'R4')).toBe(false);
    expect(() => assertApprovalAccess('owner', 'R4')).toThrowError(
      expect.objectContaining({ code: 'PERMISSION_DENIED' }),
    );
  });
});
