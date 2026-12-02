/**
 * Transaction helper (WH-SPEC-001 §30.1, §40.5).
 *
 * Every state transition writes its status change and its events in ONE transaction.
 * This module makes that the only way to get a transaction, so a caller cannot
 * accidentally commit state without its events ("禁止先更新数据库再尝试追加事件").
 */

import type { Pool, PoolClient } from 'pg';

import { createTx, type Tx } from './db.js';

/** Runs a unit of work inside a transaction and returns its value. */
export type TransactionBody<T> = (tx: Tx, client: PoolClient) => Promise<T>;

/**
 * Execute `body` in a transaction bound to a checked-out client.
 *
 * Nested calls are not supported by design: a nested BEGIN would silently create a
 * savepoint-less second transaction in some drivers. If a helper needs to participate, it
 * takes a `Tx` argument instead of calling this.
 */
export async function withTransaction<T>(pool: Pool, body: TransactionBody<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = createTx(client);
    const result = await body(tx, client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // A failed ROLLBACK means the connection is unusable; the pool discards it.
    }
    throw err;
  } finally {
    client.release();
  }
}
