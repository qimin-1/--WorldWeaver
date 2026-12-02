/**
 * Node replacement (§35.13).
 *
 * Replacing a machine is an operational move, not a state edit: deployments move to the new node,
 * the old node's credential is revoked, and the caller gets a count of what moved. Presence
 * sessions are *not* touched — an agent standing in a region is a fact about the world, not about
 * which machine runs it.
 */

import { and, eq } from 'drizzle-orm';

import { ProtocolError } from '@world-harness/protocol';
import { tables, type Tx } from '@world-harness/events';

export interface ReplacementResult {
  readonly moved_deployments: number;
  readonly revoked_old_node: boolean;
  readonly newNodeId: string;
}

export async function replaceNode(
  tx: Tx,
  input: {
    tenantId: string;
    oldNodeId: string;
    newNode: {
      readonly slug: string;
      readonly hostname: string;
      readonly os: string;
      readonly arch: string;
      readonly agentVersion: string;
    };
    nowMs: number;
  },
): Promise<ReplacementResult> {
  const [oldNode] = await tx
    .select()
    .from(tables.nodes)
    .where(and(eq(tables.nodes.id, input.oldNodeId), eq(tables.nodes.tenantId, input.tenantId)))
    .for('update');

  if (oldNode === undefined) throw new ProtocolError('VALIDATION_FAILED', 'no such node');
  if (oldNode.status === 'revoked') {
    throw new ProtocolError('VALIDATION_FAILED', 'this node was already replaced or revoked');
  }

  const [existingNew] = await tx
    .select()
    .from(tables.nodes)
    .where(
      and(eq(tables.nodes.tenantId, input.tenantId), eq(tables.nodes.slug, input.newNode.slug)),
    );

  let newNodeId: string;
  if (existingNew !== undefined) {
    if (existingNew.status === 'revoked') {
      throw new ProtocolError('VALIDATION_FAILED', 'the replacement node is revoked');
    }
    newNodeId = existingNew.id;
  } else {
    const [inserted] = await tx
      .insert(tables.nodes)
      .values({
        id: `node-${input.nowMs.toString(36)}-${Math.floor(Math.random() * 1000)}`,
        tenantId: input.tenantId,
        slug: input.newNode.slug,
        hostname: input.newNode.hostname,
        os: input.newNode.os,
        arch: input.newNode.arch,
        agentVersion: input.newNode.agentVersion,
        // No credential yet, so the node is enrolling rather than active: enrolment issues one.
        status: 'enrolling',
        credentialHash: null,
      })
      .returning({ id: tables.nodes.id });
    if (inserted === undefined) throw new Error('node insert returned no row');
    newNodeId = inserted.id;
  }

  const moved = await tx
    .update(tables.regionDeployments)
    .set({ nodeId: newNodeId, updatedAt: new Date(input.nowMs) })
    .where(
      and(
        eq(tables.regionDeployments.tenantId, input.tenantId),
        eq(tables.regionDeployments.nodeId, input.oldNodeId),
        eq(tables.regionDeployments.status, 'running'),
      ),
    )
    .returning({ id: tables.regionDeployments.id });

  // The old node loses its credential and its status; the deployment rows now point elsewhere.
  const revoked = await tx
    .update(tables.nodes)
    .set({
      status: 'revoked',
      credentialHash: null,
      online: false,
      updatedAt: new Date(input.nowMs),
    })
    .where(eq(tables.nodes.id, input.oldNodeId))
    .returning({ id: tables.nodes.id });

  return {
    moved_deployments: moved.length,
    revoked_old_node: revoked.length > 0,
    newNodeId,
  };
}
