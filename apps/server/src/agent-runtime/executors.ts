/**
 * The capabilities the centre executes itself (WH-SPEC-001 §11.3, §21.4).
 *
 * A capability is offered to agents only when two things are true at once: it is implemented
 * here, and it is registered in the tenant's catalogue. The first keeps the model from being
 * shown a tool nobody can run; the second keeps a tenant from reaching a capability nobody
 * declared for it.
 *
 * Everything in this registry is a read the centre can do from its own rows. A capability that
 * has to reach a node — reading service state, restarting a service — needs a command channel
 * to that node and is not here until there is one; listing it without that would be a tool that
 * always fails.
 */

import type { Db } from '@world-harness/events';
import {
  BUILTIN_CAPABILITIES,
  capabilityByName,
  type CapabilityDefinition,
  type ProviderOutcome,
} from '@world-harness/capabilities';
import { latestNodeMetrics } from '@world-harness/nodes';
import { ProtocolError } from '@world-harness/protocol';

import type { CapabilityExecutorEntry } from './toolkit.js';

const PARAMETERS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'server.metrics.read.v1': {
    type: 'object',
    properties: {
      node_id: {
        type: 'string',
        description: 'The id of one node, as returned by a previous read. Omit to read every node.',
      },
    },
  },
};

export const CENTRE_CAPABILITY_NAMES: readonly string[] = Object.keys(PARAMETERS);

/** The argument schema the gateway validates against; `undefined` for a capability this centre does not run. */
export function centreCapabilitySchema(
  name: string,
): Readonly<Record<string, unknown>> | undefined {
  return PARAMETERS[name];
}

function definitionOf(name: string): CapabilityDefinition {
  const definition = BUILTIN_CAPABILITIES.find((candidate) => candidate.name === name);
  if (definition === undefined) {
    throw new ProtocolError('INTERNAL', `capability ${name} has an executor but no declaration`);
  }
  return definition;
}

async function readMetrics(
  db: Db,
  tenantId: string,
  parameters: Record<string, unknown>,
): Promise<ProviderOutcome> {
  const asked = parameters['node_id'];
  const nodeId = typeof asked === 'string' && asked.trim().length > 0 ? asked.trim() : undefined;

  const metrics = await latestNodeMetrics(db, tenantId, nodeId === undefined ? {} : { nodeId });
  if (metrics.length === 0) {
    return {
      kind: 'failed',
      errorCode: 'NODE_NOT_FOUND',
      message: nodeId === undefined ? 'no node is enrolled' : `node ${nodeId} is not enrolled`,
    };
  }
  if (!metrics.some((metric) => metric.observed_at !== null)) {
    return {
      kind: 'failed',
      errorCode: 'NODE_NO_DATA',
      message: 'no node has reported a heartbeat yet',
    };
  }
  return { kind: 'succeeded', output: { nodes: metrics } };
}

/** Build the executors of a tenant from the capabilities implemented here and registered there. */
export async function centreExecutors(
  db: Db,
  tenantId: string,
): Promise<ReadonlyMap<string, CapabilityExecutorEntry>> {
  const executors = new Map<string, CapabilityExecutorEntry>();
  for (const name of CENTRE_CAPABILITY_NAMES) {
    const registered = await capabilityByName(db, tenantId, name);
    if (registered === null) continue;

    const entry: CapabilityExecutorEntry = {
      definition: definitionOf(name),
      parameters: PARAMETERS[name]!,
      capabilityId: registered.capability_id,
      async invoke({ parameters }) {
        try {
          return await readMetrics(db, tenantId, parameters);
        } catch (err) {
          // A read that threw did not happen, so this is a failure, not an unknown outcome.
          return {
            kind: 'failed',
            errorCode: err instanceof ProtocolError ? err.code : 'INTERNAL',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    };
    executors.set(name, entry);
  }
  return executors;
}
