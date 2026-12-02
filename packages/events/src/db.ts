/**
 * Database access layer.
 *
 * Queries are built with Drizzle's typed query builder, never by assembling SQL strings.
 * Values always travel as bound parameters — the builder emits `$1, $2, …` and passes the
 * values separately, so there is no code path in this package that concatenates a runtime
 * value into SQL text.
 */

import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import * as schema from './schema.js';

/** A Drizzle handle bound to a pool, for statements outside a transaction. */
export type Db = NodePgDatabase<typeof schema>;

/** A Drizzle handle bound to a single client, for use inside a transaction. */
export type Tx = NodePgDatabase<typeof schema>;

export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema });
}

/** Bind a Drizzle handle to an already-checked-out client (inside a transaction). */
export function createTx(client: PoolClient): Tx {
  return drizzle(client, { schema });
}

export { schema };
