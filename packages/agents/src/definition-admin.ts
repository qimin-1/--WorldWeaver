/**
 * Agent definition administration (WH-SPEC-001 §8.1, §37.1, §39.1).
 *
 * The separation this module preserves:
 *
 *  - creating a definition writes a *draft* (version 0) that no instance may pin;
 *  - publishing copies a validated payload into an immutable version and makes it referenceable;
 *  - editing after publication never mutates an old version — the next publish gets a new number.
 *
 * Without the draft/published split, an operator edit would silently change what a running task
 * believes the agent is, which §8.1 forbids.
 */

import { and, desc, eq } from 'drizzle-orm';

import { AGENT_EVENTS, newId, ProtocolError } from '@world-harness/protocol';
import { EventStore, tables, type Db, type Tx } from '@world-harness/events';

import {
  AGENT_ROLES,
  validateDefinition,
  type AgentDefinitionPayload,
  type AgentRole,
} from './definition.js';

export interface AgentDefinitionView {
  readonly id: string;
  readonly slug: string;
  readonly display_name: string;
  readonly role: string;
  readonly status: string;
  readonly current_version: number;
}

export interface CreateAgentDefinitionInput {
  readonly tenantId: string;
  readonly slug: string;
  readonly definition: AgentDefinitionPayload;
  readonly createdBy: string;
  readonly nowMs?: number;
}

export interface PublishAgentDefinitionInput {
  readonly tenantId: string;
  readonly definitionId: string;
  /** Omit to publish the stored draft payload. */
  readonly definition?: AgentDefinitionPayload;
  readonly publishedBy: string;
  readonly nowMs?: number;
}

function toView(row: typeof tables.agentDefinitions.$inferSelect): AgentDefinitionView {
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.displayName,
    role: row.role,
    status: row.status,
    current_version: row.currentVersion,
  };
}

function requireSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(trimmed)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      'slug must be lower-case letters, digits and hyphens, starting with a letter or digit',
    );
  }
  return trimmed;
}

function requireRole(role: string): AgentRole {
  if (!AGENT_ROLES.includes(role as AgentRole)) {
    throw new ProtocolError('VALIDATION_FAILED', `unknown role ${role}`);
  }
  return role as AgentRole;
}

export async function listAgentDefinitions(
  db: Db | Tx,
  tenantId: string,
): Promise<readonly AgentDefinitionView[]> {
  const rows = await db
    .select()
    .from(tables.agentDefinitions)
    .where(eq(tables.agentDefinitions.tenantId, tenantId))
    .orderBy(desc(tables.agentDefinitions.updatedAt));
  return rows.map(toView);
}

export async function getAgentDefinition(
  db: Db | Tx,
  tenantId: string,
  definitionId: string,
): Promise<{
  definition: AgentDefinitionView;
  draft: AgentDefinitionPayload | null;
  published: readonly {
    version_no: number;
    definition: AgentDefinitionPayload;
    published_at: string;
  }[];
} | null> {
  const [row] = await db
    .select()
    .from(tables.agentDefinitions)
    .where(
      and(
        eq(tables.agentDefinitions.tenantId, tenantId),
        eq(tables.agentDefinitions.id, definitionId),
      ),
    )
    .limit(1);
  if (row === undefined) return null;

  const versions = await db
    .select()
    .from(tables.agentDefinitionVersions)
    .where(
      and(
        eq(tables.agentDefinitionVersions.tenantId, tenantId),
        eq(tables.agentDefinitionVersions.agentDefinitionId, definitionId),
      ),
    )
    .orderBy(desc(tables.agentDefinitionVersions.versionNo));

  const draft = versions.find((version) => version.versionNo === 0);
  return {
    definition: toView(row),
    draft: draft === undefined ? null : (draft.definition as AgentDefinitionPayload),
    published: versions
      .filter((version) => version.versionNo > 0)
      .map((version) => ({
        version_no: version.versionNo,
        definition: version.definition as AgentDefinitionPayload,
        published_at: version.publishedAt.toISOString(),
      })),
  };
}

export async function createAgentDefinition(
  tx: Tx,
  input: CreateAgentDefinitionInput,
): Promise<AgentDefinitionView> {
  const nowMs = input.nowMs ?? Date.now();
  const slug = requireSlug(input.slug);
  validateDefinition(input.definition);
  const role = requireRole(input.definition.role);

  const [existing] = await tx
    .select({ id: tables.agentDefinitions.id })
    .from(tables.agentDefinitions)
    .where(
      and(
        eq(tables.agentDefinitions.tenantId, input.tenantId),
        eq(tables.agentDefinitions.slug, slug),
      ),
    )
    .limit(1);
  if (existing !== undefined) {
    throw new ProtocolError('VALIDATION_FAILED', `agent definition slug ${slug} already exists`);
  }

  const id = newId(nowMs);
  await tx.insert(tables.agentDefinitions).values({
    id,
    tenantId: input.tenantId,
    slug,
    displayName: input.definition.display_name,
    role,
    status: 'draft',
    currentVersion: 0,
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs),
  });

  // Version 0 is the draft. It is deliberately outside the published range (>=1), so an
  // instance that pins "version 1" can never accidentally pick up an unpublished edit.
  await tx.insert(tables.agentDefinitionVersions).values({
    agentDefinitionId: id,
    versionNo: 0,
    tenantId: input.tenantId,
    role,
    definition: input.definition,
    publishedAt: new Date(nowMs),
    publishedBy: input.createdBy,
  });

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'user', id: input.createdBy },
      subject: { kind: 'agent_definition', id },
      principal_id: input.createdBy,
      sensitivity: 'internal',
      event_type: AGENT_EVENTS.definitionCreated,
      data: {
        definition_id: id,
        slug,
        display_name: input.definition.display_name,
        role,
        status: 'draft',
      },
    },
    newId(nowMs),
  );

  return {
    id,
    slug,
    display_name: input.definition.display_name,
    role,
    status: 'draft',
    current_version: 0,
  };
}

export async function publishAgentDefinition(
  tx: Tx,
  input: PublishAgentDefinitionInput,
): Promise<AgentDefinitionView> {
  const nowMs = input.nowMs ?? Date.now();

  const [row] = await tx
    .select()
    .from(tables.agentDefinitions)
    .where(
      and(
        eq(tables.agentDefinitions.tenantId, input.tenantId),
        eq(tables.agentDefinitions.id, input.definitionId),
      ),
    )
    .for('update');
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'agent definition does not exist');
  }
  if (row.status === 'archived') {
    throw new ProtocolError('VALIDATION_FAILED', 'an archived definition cannot be published');
  }

  let payload = input.definition;
  if (payload === undefined) {
    const [draft] = await tx
      .select({ definition: tables.agentDefinitionVersions.definition })
      .from(tables.agentDefinitionVersions)
      .where(
        and(
          eq(tables.agentDefinitionVersions.tenantId, input.tenantId),
          eq(tables.agentDefinitionVersions.agentDefinitionId, input.definitionId),
          eq(tables.agentDefinitionVersions.versionNo, 0),
        ),
      )
      .limit(1);
    if (draft === undefined) {
      throw new ProtocolError(
        'VALIDATION_FAILED',
        'the definition has no draft payload to publish',
      );
    }
    payload = draft.definition as AgentDefinitionPayload;
  }
  validateDefinition(payload);
  const role = requireRole(payload.role);

  const nextVersion = row.currentVersion + 1;
  await tx.insert(tables.agentDefinitionVersions).values({
    agentDefinitionId: row.id,
    versionNo: nextVersion,
    tenantId: input.tenantId,
    role,
    definition: payload,
    publishedAt: new Date(nowMs),
    publishedBy: input.publishedBy,
  });

  await tx
    .update(tables.agentDefinitions)
    .set({
      displayName: payload.display_name,
      role,
      status: 'active',
      currentVersion: nextVersion,
      updatedAt: new Date(nowMs),
      version: row.version + 1,
    })
    .where(
      and(
        eq(tables.agentDefinitions.tenantId, input.tenantId),
        eq(tables.agentDefinitions.id, input.definitionId),
      ),
    );

  const store = new EventStore(tx);
  await store.append(
    {
      tenant_id: input.tenantId,
      occurred_at: new Date(nowMs).toISOString(),
      received_at: new Date(nowMs).toISOString(),
      source: { kind: 'user', id: input.publishedBy },
      subject: { kind: 'agent_definition', id: row.id },
      principal_id: input.publishedBy,
      sensitivity: 'internal',
      event_type: AGENT_EVENTS.definitionPublished,
      data: {
        definition_id: row.id,
        version_no: nextVersion,
        role,
        display_name: payload.display_name,
      },
    },
    newId(nowMs),
  );

  return {
    id: row.id,
    slug: row.slug,
    display_name: payload.display_name,
    role,
    status: 'active',
    current_version: nextVersion,
  };
}
