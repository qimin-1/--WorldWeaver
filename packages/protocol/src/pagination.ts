/** Opaque keyset pagination shared by public list APIs (§29.1, §46.5). */

import { ProtocolError } from './errors.js';

export interface CreatedAtCursor {
  readonly created_at: string;
  readonly id: string;
}

export interface PageRequest {
  readonly limit: number;
  readonly cursor: CreatedAtCursor | null;
}

export function parsePage(
  limitRaw: string | undefined,
  cursorRaw: string | undefined,
): PageRequest {
  const parsedLimit = limitRaw === undefined ? 50 : Number(limitRaw);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
    throw new ProtocolError('VALIDATION_FAILED', 'limit must be a positive integer');
  }
  if (cursorRaw === undefined || cursorRaw.length === 0) {
    return { limit: Math.min(parsedLimit, 200), cursor: null };
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursorRaw, 'base64url').toString('utf8')) as {
      created_at?: unknown;
      id?: unknown;
    };
    if (
      typeof decoded.created_at !== 'string' ||
      !Number.isFinite(Date.parse(decoded.created_at)) ||
      typeof decoded.id !== 'string' ||
      decoded.id.length === 0
    ) {
      throw new Error('invalid cursor shape');
    }
    return {
      limit: Math.min(parsedLimit, 200),
      cursor: { created_at: new Date(decoded.created_at).toISOString(), id: decoded.id },
    };
  } catch {
    throw new ProtocolError('VALIDATION_FAILED', 'cursor is not valid');
  }
}

export function nextCreatedAtCursor(
  row: { createdAt: Date; id: string } | undefined,
  hasMore: boolean,
): string | null {
  if (!hasMore || row === undefined) return null;
  return Buffer.from(
    JSON.stringify({ created_at: row.createdAt.toISOString(), id: row.id }),
    'utf8',
  ).toString('base64url');
}
