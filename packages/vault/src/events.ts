/**
 * Vault audit events (§38.4).
 *
 * Every event here records *what happened to a reference* — never the material. The helper
 * takes a closed payload type so a caller cannot accidentally pass the secret itself: the shape
 * has no field that could hold it, and the sensitivity is pinned to `private`.
 */

import { newId } from '@world-harness/protocol';
import { EventStore, type Tx } from '@world-harness/events';
import { VAULT_EVENTS } from '@world-harness/protocol';

export interface VaultEventData {
  readonly secret_id: string;
  readonly secret_name: string;
  readonly grant_id?: string;
  readonly task_id?: string;
  readonly capability?: string;
  readonly target_service?: string;
  readonly reason?: string;
  readonly uses_left?: number;
}

export async function appendVaultEvent(
  tx: Tx,
  tenantId: string,
  eventType: string,
  data: VaultEventData,
  nowMs: number,
  principalId?: string,
): Promise<void> {
  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: tenantId,
      event_type: eventType,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'system', id: 'vault' },
      subject: { kind: 'secret', id: data.secret_id },
      data,
      sensitivity: 'private',
      ...(principalId === undefined ? {} : { principal_id: principalId }),
      ...(data.task_id === undefined ? {} : { task_id: data.task_id }),
    },
    newId(),
  );
}

export { VAULT_EVENTS };
