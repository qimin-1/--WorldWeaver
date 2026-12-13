/**
 * Centre HTTP API (WH-SPEC-001 §29, §35.8).
 *
 * Wiring only: routes authenticate, validate, call a domain function and serialise the result. No
 * business rule lives here (§17.1 "入口文件只做装配").
 *
 * Two design points that matter for correctness:
 *
 *  - **Every write goes through a transaction** and appends its events, so the API cannot produce
 *    state without a matching fact (§30.1).
 *  - **The projection is the only read model the UI gets.** Routes return `WorldView`-shaped data
 *    or thin detail rows; none of them re-interpret events for the browser (§24.1).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { Pool } from 'pg';

import { hashPassword, verifyPassword, verifyPasswordAgainstDummy } from '@world-harness/identity';
import {
  registerCapability,
  seedBuiltinCapabilities,
  type CapabilityDefinition,
} from '@world-harness/capabilities';
import {
  activeModelProfile,
  createAgentDefinition,
  detectCrashedAgents,
  getAgentDefinition,
  listAgentDefinitions,
  pauseInstance,
  profileModel,
  publishAgentDefinition,
  readModelProfile,
  recoverCrashedAgent,
  resumeInstance,
  switchModelProfile,
  type AgentDefinitionPayload,
} from '@world-harness/agents';
import {
  describeConfig,
  loadConfig,
  jsonLineSink,
  startWorkerLoop,
  type AppConfig,
  assertMayStartWork,
  readGlobalStop,
  resumeWorld,
  stopWorld,
} from '@world-harness/kernel';
import {
  EventStore,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
  type Tx,
} from '@world-harness/events';
import { buildWorldView, tasksInRegion } from '@world-harness/ui-projection';
import { FilesystemBlobStore } from '@world-harness/artifacts';
import {
  acknowledgeCancel,
  createSchedule,
  createTask,
  getSchedule,
  listScheduleRuns,
  listSchedules,
  pauseSchedule,
  requestCancel,
  resumeSchedule,
  rollUpSubtasks,
  unfinishedTasksOf,
  type CatchUpPolicy,
  type OverlapPolicy,
  type TaskBudget,
} from '@world-harness/tasks';
import {
  beginDrain,
  cancelDrain,
  capacityForRegion,
  closeSession,
  completeDrain,
  drainStatus,
  enterRegionForTask,
  revokeSession as revokePresenceSession,
  sessionsInRegion,
  suspendAllSessions,
  suspendSessionsForTask,
  updateRegionConfiguration,
  type RegionConfigurationPatch,
} from '@world-harness/regions';
import {
  nextCreatedAtCursor,
  parsePage,
  ProtocolError,
  newId,
  toErrorEnvelope,
  type EventEnvelope,
  type Sensitivity,
} from '@world-harness/protocol';
import {
  assertApprovalAccess,
  assertApprovalDecisionAllowed,
  canAccessApproval,
  decideApproval,
  revokeApproval,
} from '@world-harness/policies';
import {
  EncryptedFileSecretProvider,
  InMemorySecretProvider,
  createSecret,
  grantsForTask,
  listSecrets,
  revokeSecret,
  rotateSecret,
  type SecretProvider,
} from '@world-harness/vault';
import {
  CAPABILITY_TARGETS,
  executeHighRiskAction,
  prepareHighRiskAction,
  reconcileHighRiskAction,
} from '@world-harness/simulations';
import {
  addSource,
  deliverDigest,
  listDigests,
  listSources,
  runNewsCycle,
} from '@world-harness/region-news';
import {
  approveProposal as approveProjectProposal,
  candidatesFromNews,
  evaluateRepository,
  searchAndEvaluateDiscoveryQuery,
  listDiscoveryCandidates,
  PublicProjectSearcher,
  listProposals as listProjectProposals,
  listDiscoveryQueries,
  rejectProposal as rejectProjectProposal,
  saveDiscoveryQuery,
  PublicRepositoryReader,
} from '@world-harness/region-discovery';
import {
  approveReplica,
  canaryReplica,
  compareReplicaContract,
  createReplicaSpec,
  independentlyVerifyReplica,
  listReplicaSpecs,
  reviewReplicaSafety,
  rollbackReplica,
  runReplicaSandbox,
} from '@world-harness/region-replica';
import {
  applyOptimization,
  approveOptimization,
  collectMetrics,
  listFeedback,
  listProposals as listOptimizationProposals,
  proposeOptimization,
  recordFeedback,
  rollbackOptimization,
  setCanary,
} from '@world-harness/region-optimization';
import {
  activate,
  createBlueprint,
  findSimilar,
  generatePackage,
  latestSandboxReport,
  listBlueprints,
  listPackages,
  promoteToCanary,
  retire,
  runSandbox,
  transitionBlueprint,
} from '@world-harness/region-creator';

import { createDemoConnector } from './news-demo.js';
import { DemoRegionAdapter } from './sandbox-demo.js';
import { simulationEntry } from './simulations.js';
import {
  exportRegion,
  importRegion,
  pendingReconciliation,
  replayProjectionAndAssertReadOnly,
  type RegionBundle,
} from '@world-harness/continuity';
import {
  SimulatedDeviceConnector,
  collectDeviceObservation,
  grantSource,
  listAuthorisations,
  listDevices as listDeviceViews,
  registerDevice,
  reportHealth,
  revokeDevice,
  revokeSource,
} from '@world-harness/region-devices';
import { BacktestRefused, runBacktest } from '@world-harness/region-quant';
import {
  COMMERCE_READ_CAPABILITIES,
  COMMERCE_WRITE_CAPABILITY,
  CommerceAdapter,
} from '@world-harness/region-commerce';
import { MediaWorkspaceAdapter } from '@world-harness/region-media';

import {
  SESSION_COOKIE,
  createSession,
  requireIdentity,
  requireRole,
  resolveSession,
  revokeSession,
  type SessionIdentity,
} from './auth.js';
import { ConfiguredModelRuntime, type ChatModelRuntime } from './model-runtime.js';
import {
  assertCanRunAgents,
  countConnectedModelProviders,
  startAgentRuntimeForServer,
} from './agent-runtime/index.js';
import {
  connectModelProvider,
  disableModelProvider,
  probeModelProvider,
  switchProfileModel,
} from './model-provider-admin.js';
import { registerReadApi } from './read-api.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The model runtime the routes use. `main` hands it to the agent runtime. */
    modelRuntime: ChatModelRuntime;
  }
}

// Captured once when the module loads, which is process start for the server entry point. The
// health response must describe the process lifetime, not the moment of the request.
const PROCESS_STARTED_AT = new Date().toISOString();

export interface ServerDeps {
  readonly config: AppConfig;
  readonly pool: Pool;
  readonly db: Db;
  /** Optional explicit runtime for tests or an alternate provider deployment. */
  readonly modelRuntime?: ChatModelRuntime;
}

/**
 * Build the Fastify instance. Exported so tests can inject a fake database and run the routes
 * through a real HTTP stack (inject) without binding a port.
 */
export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { config, pool, db } = deps;
  const tenantRows = await db.select({ id: tables.tenants.id }).from(tables.tenants);
  for (const tenant of tenantRows) await seedBuiltinCapabilities(db, tenant.id);

  /**
   * The vault provider is chosen once, at boot (§23.1). Production without a key never reaches
   * here — `loadConfig` refuses it — so a missing key means "development, in-memory provider".
   */
  const vault: SecretProvider =
    config.vault.key === null
      ? new InMemorySecretProvider()
      : new EncryptedFileSecretProvider({ directory: config.vault.dir, key: config.vault.key });

  const modelRuntime =
    deps.modelRuntime ??
    new ConfiguredModelRuntime(
      db,
      config.models.provider,
      config.models.allowExternalSensitiveData,
      undefined,
      vault,
    );
  if (modelRuntime instanceof ConfiguredModelRuntime) {
    for (const tenant of tenantRows) await modelRuntime.ensureCatalogue(tenant.id);
  }

  /**
   * With the agent runtime on, a message is answered by the agent itself: the runtime claims it,
   * runs a turn with tools, and posts the reply (§8.3, §8.5). The route then only acknowledges
   * it. The synchronous single-shot reply further down is kept for deployments with the runtime
   * off, so a chat box never silently stops answering.
   */
  const agentsAnswer = config.agents.enabled;
  if (agentsAnswer) assertCanRunAgents(modelRuntime);

  const app = Fastify({
    logger: { level: config.logging.level },
    // Request bodies are small by design; a huge body is a mistake or an attack (§43.9).
    bodyLimit: 1_000_000,
  });
  app.decorate('modelRuntime', modelRuntime);

  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket);

  // Browser and API responses share the same security floor (§23.3, §43.10).
  // Production assets are same-origin; inline styles are allowed for the canvas
  // layout, while scripts, frames, objects and outbound form targets stay closed.
  app.addHook('onSend', async (_request, reply) => {
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  });

  // Cookie-authenticated writes need CSRF protection in addition to SameSite=Lax.
  // Browser cross-site requests carry Fetch Metadata and/or Origin. Non-browser
  // node/API clients do not, so the node credential protocol remains unchanged.
  app.addHook('preHandler', async (request, reply) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    const fetchSite = request.headers['sec-fetch-site'];
    if (fetchSite === 'cross-site') {
      return reply
        .code(403)
        .send(
          toErrorEnvelope(new ProtocolError('PERMISSION_DENIED', 'cross-site writes are refused')),
        );
    }
    const origin = request.headers.origin;
    if (origin === undefined) return;
    const requestOrigin = `${request.protocol}://${request.host}`;
    const allowed = new Set([requestOrigin, config.server.publicBaseUrl, ...config.cors.origins]);
    if (!allowed.has(origin)) {
      return reply
        .code(403)
        .send(
          toErrorEnvelope(new ProtocolError('PERMISSION_DENIED', 'request origin is not allowed')),
        );
    }
  });

  /**
   * Artifact bytes live outside PostgreSQL (§18.1). The local provider is the supported
   * implementation in this build; `WH_ARTIFACT_PROVIDER=s3` is validated at startup but no S3
   * client is bundled, so the server still uses the local store and the deployment report records
   * that as an external-unverified item rather than pretending otherwise.
   */
  const blobStore = new FilesystemBlobStore(config.artifacts.localDir);

  // -------------------------------------------------------------------------
  // Identity per request
  // -------------------------------------------------------------------------
  const identityOf = async (request: FastifyRequest): Promise<SessionIdentity | null> =>
    resolveSession(db, request.cookies[SESSION_COOKIE]);

  /** Convert a domain error into the standard envelope (§6.5) with a matching HTTP status. */
  const fail = (
    reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    err: unknown,
  ) => {
    if (err instanceof ProtocolError) {
      return reply.code(httpStatusFor(err.code)).send(err.toEnvelope());
    }
    return reply.code(500).send(toErrorEnvelope(err));
  };

  // -------------------------------------------------------------------------
  // Health (unauthenticated, minimal)
  // -------------------------------------------------------------------------
  app.get('/api/v1/health', async () => ({
    status: 'ok',
    service: 'world-harness',
    version: '0.1.0',
    started_at: PROCESS_STARTED_AT,
  }));

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------
  app.post<{ Body: { username?: string; password?: string; tenant?: string } }>(
    '/api/v1/auth/login',
    async (request, reply) => {
      const username = request.body?.username ?? '';
      const password = request.body?.password ?? '';
      const tenantSlug = request.body?.tenant?.trim() ?? '';

      /**
       * Usernames are unique per tenant, not globally (§18.3). A login without a tenant is
       * unambiguous only while the username exists in exactly one tenant; otherwise the caller
       * must name the tenant. Silently picking the first match would let one tenant's operator
       * authenticate into another tenant that happens to reuse the same username.
       */
      const query = db
        .select({
          user: tables.users,
          tenantSlug: tables.tenants.slug,
        })
        .from(tables.users)
        .innerJoin(tables.tenants, eq(tables.users.tenantId, tables.tenants.id))
        .where(
          tenantSlug.length === 0
            ? eq(tables.users.username, username)
            : and(eq(tables.users.username, username), eq(tables.tenants.slug, tenantSlug)),
        )
        .limit(2);

      const rows = await query;
      if (rows.length > 1 && tenantSlug.length === 0) {
        return fail(
          reply,
          new ProtocolError(
            'VALIDATION_FAILED',
            'this username exists in more than one tenant; specify the tenant',
            { details: { field: 'tenant' } },
          ),
        );
      }

      const row = rows[0];
      if (row === undefined) {
        // Spend comparable time so a missing username is not detectable by timing (§23.3).
        await verifyPasswordAgainstDummy(password);
        return fail(reply, new ProtocolError('AUTHENTICATION_FAILED', 'invalid credentials'));
      }

      const user = row.user;
      const ok = await verifyPassword(password, user.passwordHash);
      if (!ok) {
        return fail(reply, new ProtocolError('AUTHENTICATION_FAILED', 'invalid credentials'));
      }

      const session = await createSession(db, {
        tenantId: user.tenantId,
        userId: user.id,
        ttlSeconds: config.sessions.ttlSeconds,
      });

      return reply
        .setCookie(SESSION_COOKIE, session.token, {
          httpOnly: true,
          sameSite: 'lax',
          secure: config.isProduction,
          path: '/',
          expires: session.expiresAt,
        })
        .send({
          user: {
            id: user.id,
            username: user.username,
            display_name: user.displayName,
            role: user.role,
          },
          tenant: { id: user.tenantId, slug: row.tenantSlug },
        });
    },
  );

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const identity = await identityOf(request);
    if (identity !== null) {
      await revokeSession(db, identity.tenantId, identity.sessionId, 'user logged out');
    }
    return reply.clearCookie(SESSION_COOKIE, { path: '/' }).send({ ok: true });
  });

  /**
   * "Who am I?" — a question, not an error.
   *
   * Returns 200 with `user: null` when there is no session. A 401 here is semantically defensible
   * but makes every first page load log a failed request in the browser console, which trains
   * operators to ignore console errors.
   */
  app.get('/api/v1/auth/me', async (request) => {
    const identity = await identityOf(request);
    return {
      user:
        identity === null
          ? null
          : { id: identity.userId, username: identity.username, role: identity.role },
    };
  });

  // -------------------------------------------------------------------------
  // World projection (§24)
  // -------------------------------------------------------------------------
  app.get('/api/v1/world/projection', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return await buildWorldView(db, {
        tenantId: identity.tenantId,
        viewerPrincipalId: identity.userId,
        // The viewer's clearance decides what the payload contains; the UI does not filter.
        maxSensitivity: identity.role === 'owner' ? 'sensitive' : 'internal',
        viewerRole: identity.role,
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Agents
  // -------------------------------------------------------------------------
  app.get('/api/v1/agents', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const rows = await db
        .select({ instance: tables.agentInstances, definition: tables.agentDefinitions })
        .from(tables.agentInstances)
        .innerJoin(
          tables.agentDefinitions,
          eq(tables.agentInstances.agentDefinitionId, tables.agentDefinitions.id),
        )
        .where(eq(tables.agentInstances.tenantId, identity.tenantId));

      return {
        agents: rows.map(({ instance, definition }) => ({
          id: instance.id,
          definition_id: instance.agentDefinitionId,
          display_name: definition.displayName,
          role: definition.role,
          status: instance.status,
          current_task_id: instance.currentTaskId,
          current_region_id: instance.currentRegionId,
          current_step: instance.currentStep,
          last_progress_at: instance.lastProgressAt?.toISOString() ?? null,
        })),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/agents/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const rows = await db
        .select({ instance: tables.agentInstances, definition: tables.agentDefinitions })
        .from(tables.agentInstances)
        .innerJoin(
          tables.agentDefinitions,
          eq(tables.agentInstances.agentDefinitionId, tables.agentDefinitions.id),
        )
        .where(
          and(
            eq(tables.agentInstances.tenantId, identity.tenantId),
            eq(tables.agentInstances.id, request.params.id),
          ),
        )
        .limit(1);

      const row = rows[0];
      if (row === undefined) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'agent not found' } });
      }

      // The conversation is the task inbox, not a separate chat log: every message is a fact that
      // went through the classified inbox (§8.5, §26.2).
      const messages = await db
        .select()
        .from(tables.taskInbox)
        .where(
          and(
            eq(tables.taskInbox.tenantId, identity.tenantId),
            eq(tables.taskInbox.agentInstanceId, request.params.id),
          ),
        )
        .orderBy(desc(tables.taskInbox.createdAt))
        .limit(50);

      return {
        agent: {
          id: row.instance.id,
          display_name: row.definition.displayName,
          role: row.definition.role,
          status: row.instance.status,
          current_task_id: row.instance.currentTaskId,
          current_step: row.instance.currentStep,
          last_heartbeat_at: row.instance.lastHeartbeatAt?.toISOString() ?? null,
          last_progress_at: row.instance.lastProgressAt?.toISOString() ?? null,
        },
        messages: messages
          .map((message) => ({
            id: message.id,
            kind: message.kind,
            body: message.body,
            claimed_at: message.claimedAt?.toISOString() ?? null,
            created_at: message.createdAt.toISOString(),
          }))
          .reverse(),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // The engine an agent uses now, and the switch that changes it without touching identity
  // (§3.2, AG-01). Read is open to any signed-in user; switching needs the operator role.
  app.get<{ Params: { id: string } }>('/api/v1/agents/:id/profile', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const active = await withTransaction(pool, async (_tx, client) =>
        activeModelProfile(createTx(client), identity.tenantId, request.params.id),
      );
      const profile = await withTransaction(pool, async (_tx, client) =>
        readModelProfile(createTx(client), identity.tenantId, active.profileSlug),
      );
      return {
        profile: {
          ...active,
          display_name: profile.displayName,
          max_sensitivity: profile.maxSensitivity,
          primary: profileModel(profile),
        },
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { profile_slug?: string; reason?: string } }>(
    '/api/v1/agents/:id/profile',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const result = await withTransaction(pool, async (_tx, client) =>
          switchModelProfile(createTx(client), {
            tenantId: identity.tenantId,
            instanceId: request.params.id,
            profileSlug: request.body?.profile_slug ?? '',
            operatorId: identity.userId,
            reason: request.body?.reason ?? 'switched by operator',
            nowMs: Date.now(),
          }),
        );
        return { switch: result };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // Agents whose heartbeat stopped while they claim to be working (AG-07). Detection is a read;
  // recovery is an operator action because it releases the task binding.
  app.get('/api/v1/agents/crashed', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const crashed = await withTransaction(pool, async (_tx, client) =>
        detectCrashedAgents(createTx(client), identity.tenantId),
      );
      return { crashed };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/agents/:id/recover',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const result = await withTransaction(pool, async (_tx, client) =>
          recoverCrashedAgent(createTx(client), {
            tenantId: identity.tenantId,
            instanceId: request.params.id,
            operatorId: identity.userId,
            nowMs: Date.now(),
            reason: request.body?.reason ?? 'heartbeat stopped',
          }),
        );
        return { recovery: result };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // Pause/resume an agent instance (§8.5, §39.1). Pausing blocks new steps; it does not
  // silently cancel an in-flight tool call — that is the task cancel path.
  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/agents/:id/pause',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const agent = await withTransaction(pool, async (_tx, client) => {
          const tx = createTx(client);
          const store = new EventStore(tx);
          return pauseInstance(
            tx,
            async (eventType, data) => {
              await store.append(
                {
                  tenant_id: identity.tenantId,
                  event_type: eventType,
                  occurred_at: new Date().toISOString(),
                  received_at: new Date().toISOString(),
                  source: { kind: 'user', id: identity.userId },
                  subject: { kind: 'agent_instance', id: request.params.id },
                  agent_instance_id: request.params.id,
                  principal_id: identity.userId,
                  sensitivity: 'internal',
                  data,
                },
                newId(),
              );
            },
            identity.tenantId,
            request.params.id,
            identity.userId,
            request.body?.reason ?? 'paused by operator',
          );
        });

        return { agent };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/agents/:id/resume', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const agent = await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const store = new EventStore(tx);
        return resumeInstance(
          tx,
          async (eventType, data) => {
            await store.append(
              {
                tenant_id: identity.tenantId,
                event_type: eventType,
                occurred_at: new Date().toISOString(),
                received_at: new Date().toISOString(),
                source: { kind: 'user', id: identity.userId },
                subject: { kind: 'agent_instance', id: request.params.id },
                agent_instance_id: request.params.id,
                principal_id: identity.userId,
                sensitivity: 'internal',
                data,
              },
              newId(),
            );
          },
          identity.tenantId,
          request.params.id,
          identity.userId,
        );
      });

      return { agent };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Agent definitions (§8.1, §39.1): draft creation and immutable publication
  // -------------------------------------------------------------------------
  app.get('/api/v1/agents/definitions', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { definitions: await listAgentDefinitions(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/agents/definitions/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const definition = await getAgentDefinition(db, identity.tenantId, request.params.id);
      if (definition === null) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'agent definition not found' } });
      }
      return definition;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: { slug?: string; definition?: AgentDefinitionPayload };
  }>('/api/v1/agents/definitions', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      const definition = body.definition;
      if (definition === undefined) {
        throw new ProtocolError('VALIDATION_FAILED', 'definition payload is required');
      }

      const created = await withTransaction(pool, async (_tx, client) =>
        createAgentDefinition(createTx(client), {
          tenantId: identity.tenantId,
          slug: body.slug ?? '',
          definition,
          createdBy: identity.userId,
          nowMs: Date.now(),
        }),
      );
      return reply.code(201).send({ definition: created });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { definition?: AgentDefinitionPayload };
  }>('/api/v1/agents/definitions/:id/publish', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const published = await withTransaction(pool, async (_tx, client) =>
        publishAgentDefinition(createTx(client), {
          tenantId: identity.tenantId,
          definitionId: request.params.id,
          ...(request.body?.definition === undefined
            ? {}
            : { definition: request.body.definition }),
          publishedBy: identity.userId,
          nowMs: Date.now(),
        }),
      );
      return { definition: published };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Send a message to an agent.
   *
   * The message is CLASSIFIED and stored in the inbox; it never directly mutates the running task.
   * A control instruction still goes through the control plane (§8.5).
   */
  app.post<{ Params: { id: string }; Body: { message?: string; kind?: string } }>(
    '/api/v1/agents/:id/messages',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const body = (request.body?.message ?? '').trim();
        if (body.length === 0) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'message must not be empty'));
        }
        if (body.length > 4000) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'message is too long'));
        }

        const agent = await db
          .select({ id: tables.agentInstances.id, tenantId: tables.agentInstances.tenantId })
          .from(tables.agentInstances)
          .where(
            and(
              eq(tables.agentInstances.tenantId, identity.tenantId),
              eq(tables.agentInstances.id, request.params.id),
            ),
          )
          .limit(1);
        if (agent[0] === undefined) {
          return reply
            .code(404)
            .send({ error: { code: 'VALIDATION_FAILED', message: 'agent not found' } });
        }

        // A cheap classification here; the agent re-validates when it acts on the message.
        const kind = classifyMessage(body, request.body?.kind);
        const messageId = newId();

        await withTransaction(pool, async (_tx, client) => {
          const tx = createTx(client);
          await tx.insert(tables.taskInbox).values({
            id: messageId,
            tenantId: identity.tenantId,
            agentInstanceId: request.params.id,
            taskId: null,
            sessionId: identity.sessionId,
            kind,
            body: { text: body, from: identity.userId },
            claimedAt: null,
          });

          const store = new EventStore(tx);
          await store.append(
            {
              tenant_id: identity.tenantId,
              event_type: 'agent.message_received',
              occurred_at: new Date().toISOString(),
              received_at: new Date().toISOString(),
              source: { kind: 'user', id: identity.userId },
              subject: { kind: 'agent_instance', id: request.params.id },
              data: { message_id: messageId, kind, preview: body.slice(0, 200) },
              principal_id: identity.userId,
            },
            newId(),
          );
        });

        if (agentsAnswer) {
          // Accepted, not answered: the reply arrives as the agent's next assistant message.
          return reply.code(202).send({ message_id: messageId, kind, status: 'accepted' });
        }

        let assistant: { content: string; provider_slug: string; model: string } | undefined;
        let modelError: { code: string; message: string } | undefined;
        if (kind === 'query' || kind === 'suggestion') {
          try {
            const traceId = newId();
            const completed = await modelRuntime.completeChat({
              tenantId: identity.tenantId,
              agentInstanceId: request.params.id,
              taskId: null,
              prompt: body,
              sensitivity: 'internal',
              traceId,
            });
            const assistantReply = {
              content: completed.content,
              provider_slug: completed.providerSlug,
              model: completed.model,
            };
            assistant = assistantReply;

            await withTransaction(pool, async (_tx, client) => {
              const tx = createTx(client);
              await tx
                .update(tables.taskInbox)
                .set({ claimedAt: new Date() })
                .where(
                  and(
                    eq(tables.taskInbox.tenantId, identity.tenantId),
                    eq(tables.taskInbox.id, messageId),
                  ),
                );
              await tx.insert(tables.taskInbox).values({
                id: newId(),
                tenantId: identity.tenantId,
                agentInstanceId: request.params.id,
                taskId: null,
                sessionId: identity.sessionId,
                kind: 'assistant',
                body: {
                  text: assistantReply.content,
                  from: request.params.id,
                  role: 'assistant',
                  provider_slug: assistantReply.provider_slug,
                  model: assistantReply.model,
                  model_request_trace: traceId,
                },
                claimedAt: new Date(),
              });
              await new EventStore(tx).append(
                {
                  tenant_id: identity.tenantId,
                  event_type: 'agent.inbox_claimed',
                  occurred_at: new Date().toISOString(),
                  received_at: new Date().toISOString(),
                  source: { kind: 'agent', id: request.params.id },
                  subject: { kind: 'agent_message', id: messageId },
                  agent_instance_id: request.params.id,
                  data: { message_id: messageId, provider: assistantReply.provider_slug },
                  principal_id: request.params.id,
                },
                newId(),
              );
            });
          } catch (error) {
            if (
              error instanceof ProtocolError &&
              ['PROVIDER_UNHEALTHY', 'VALIDATION_FAILED', 'VERSION_INCOMPATIBLE'].includes(
                error.code,
              )
            ) {
              modelError = { code: error.code, message: error.message };
            } else {
              throw error;
            }
          }
        }

        return {
          message_id: messageId,
          kind,
          ...(assistant === undefined ? {} : { reply: assistant }),
          ...(modelError === undefined ? {} : { model_error: modelError }),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.put<{
    Params: { id: string };
    Body: RegionConfigurationPatch & { expected_version?: number };
  }>('/api/v1/regions/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      if (typeof request.body?.expected_version !== 'number') {
        throw new ProtocolError('VALIDATION_FAILED', 'expected_version is required');
      }
      const { expected_version: expectedVersion, ...patch } = request.body;
      const updated = await withTransaction(pool, async (_tx, client) =>
        updateRegionConfiguration(createTx(client), {
          tenantId: identity.tenantId,
          regionId: request.params.id,
          expectedVersion,
          patch,
          actorId: identity.userId,
        }),
      );
      return { region: updated };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Region presence (§10.3, §29.2 `/regions/*`, §29.3 `POST /regions/{id}/enter`)
  // -------------------------------------------------------------------------
  app.post<{
    Params: { id: string };
    Body: {
      task_id?: string;
      agent_instance_id?: string;
      purpose?: 'worker' | 'observer';
      requested_capabilities?: string[];
      data_scope?: Record<string, unknown>;
      session_ttl_seconds?: number;
    };
  }>('/api/v1/regions/:id/enter', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const taskId = request.body?.task_id;
      if (typeof taskId !== 'string' || taskId.length === 0) {
        throw new ProtocolError('VALIDATION_FAILED', 'task_id is required to enter a region');
      }
      const purpose = request.body?.purpose ?? 'worker';
      if (purpose !== 'worker' && purpose !== 'observer') {
        throw new ProtocolError('VALIDATION_FAILED', 'purpose must be worker or observer');
      }

      // The policy that decides whether this agent may be present in this region for this task
      // lives in one place, shared with the agent's own enter_region tool.
      const declaredCapacity = await withTransaction(pool, (tx) =>
        capacityForRegion(tx, identity.tenantId, request.params.id, {
          max_workers: config.regions.defaultMaxWorkers,
          max_observers: config.regions.defaultMaxObservers,
          session_ttl_seconds: config.regions.defaultSessionTtlSeconds,
        }),
      );
      const sessionTtlSeconds =
        request.body?.session_ttl_seconds === undefined
          ? Math.min(declaredCapacity.session_ttl_seconds, config.sessions.maxTtlSeconds)
          : Math.min(
              Math.max(1, Math.floor(request.body.session_ttl_seconds)),
              config.sessions.maxTtlSeconds,
            );

      const result = await withTransaction(pool, (tx) =>
        enterRegionForTask(tx, {
          tenantId: identity.tenantId,
          regionId: request.params.id,
          taskId,
          purpose,
          ...(request.body?.agent_instance_id === undefined
            ? {}
            : { agentInstanceId: request.body.agent_instance_id }),
          ...(request.body?.requested_capabilities === undefined
            ? {}
            : { requestedCapabilities: request.body.requested_capabilities }),
          ...(request.body?.data_scope === undefined ? {} : { dataScope: request.body.data_scope }),
          capacity: declaredCapacity,
          sessionTtlSeconds,
        }),
      ).then((session) => ({
        presence_session_id: session.id,
        region_id: session.regionId,
        task_id: session.taskId,
        agent_instance_id: session.agentInstanceId,
        purpose: session.purpose,
        status: 'active' as const,
        allowed_capabilities: session.allowedCapabilities,
        expires_at: session.expiresAt,
      }));

      return reply.code(201).send(result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { session_id?: string; reason?: string };
  }>('/api/v1/regions/:id/leave', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const sessionId = request.body?.session_id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new ProtocolError('VALIDATION_FAILED', 'session_id is required');
      }

      const result = await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const [session] = await tx
          .select({ status: tables.presenceSessions.status })
          .from(tables.presenceSessions)
          .where(
            and(
              eq(tables.presenceSessions.tenantId, identity.tenantId),
              eq(tables.presenceSessions.id, sessionId),
              eq(tables.presenceSessions.regionId, request.params.id),
            ),
          )
          .limit(1);
        if (session === undefined) {
          throw new ProtocolError('VALIDATION_FAILED', 'presence session does not exist');
        }

        if (request.body?.reason !== undefined && request.body.reason.trim().length > 0) {
          const revoked = await revokePresenceSession(
            tx,
            identity.tenantId,
            sessionId,
            request.body.reason,
          );
          return { left: revoked, session_id: sessionId, status: 'revoked' };
        }

        await closeSession(tx, identity.tenantId, sessionId);
        return { left: true, session_id: sessionId, status: 'closed' };
      });

      return result;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string; sessionId: string };
    Body: { reason?: string };
  }>('/api/v1/regions/:id/sessions/:sessionId/revoke', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const revoked = await withTransaction(pool, async (_tx, client) =>
        revokePresenceSession(
          createTx(client),
          identity.tenantId,
          request.params.sessionId,
          request.body?.reason ?? 'revoked by operator',
        ),
      );
      return { revoked, session_id: request.params.sessionId };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/regions/:id/capacity', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const result = await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const [region] = await tx
          .select({ id: tables.regions.id })
          .from(tables.regions)
          .where(
            and(
              eq(tables.regions.tenantId, identity.tenantId),
              eq(tables.regions.id, request.params.id),
            ),
          )
          .limit(1);
        if (region === undefined) {
          throw new ProtocolError('VALIDATION_FAILED', 'region does not exist');
        }

        const sessions = await sessionsInRegion(tx, identity.tenantId, request.params.id);
        const capacity = await capacityForRegion(tx, identity.tenantId, request.params.id, {
          max_workers: config.regions.defaultMaxWorkers,
          max_observers: config.regions.defaultMaxObservers,
          session_ttl_seconds: config.regions.defaultSessionTtlSeconds,
        });
        return {
          region_id: request.params.id,
          workers: sessions.filter((session) => session.purpose === 'worker').length,
          observers: sessions.filter((session) => session.purpose === 'observer').length,
          max_workers: capacity.max_workers,
          max_observers: capacity.max_observers,
          sessions,
        };
      });
      return result;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { definition?: CapabilityDefinition } }>(
    '/api/v1/capabilities',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        if (request.body?.definition === undefined) {
          throw new ProtocolError('VALIDATION_FAILED', 'capability definition is required');
        }
        const capability = await registerCapability(db, identity.tenantId, request.body.definition);
        return reply.code(201).send({ capability });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------
  app.post<{
    Body: {
      title?: string;
      goal?: string;
      allowed_regions?: string[];
      allowed_capabilities?: string[];
      completion_criteria?: string[];
      budget?: TaskBudget;
      priority?: number;
      parent_task_id?: string;
      data_scope?: Record<string, unknown>;
      idempotency?: { key?: string; window_seconds?: number };
      idempotency_key?: string;
      idempotency_window_seconds?: number;
      queue?: boolean;
    };
  }>('/api/v1/tasks', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const body = request.body ?? {};

      const idempotency =
        body.idempotency !== undefined && typeof body.idempotency.key === 'string'
          ? {
              key: body.idempotency.key,
              windowSeconds: body.idempotency.window_seconds ?? 0,
            }
          : typeof body.idempotency_key === 'string'
            ? {
                key: body.idempotency_key,
                windowSeconds: body.idempotency_window_seconds ?? 0,
              }
            : undefined;

      const result = await withTransaction(pool, async (_tx, client) =>
        createTask(createTx(client), {
          tenantId: identity.tenantId,
          title: body.title ?? '',
          goal: body.goal ?? '',
          createdBy: identity.userId,
          allowedRegions: body.allowed_regions ?? [],
          allowedCapabilities: body.allowed_capabilities ?? [],
          completionCriteria: body.completion_criteria ?? [],
          budget: body.budget ?? { max_model_cost: config.models.defaultTaskBudgetMinor },
          priority: body.priority ?? 0,
          ...(body.parent_task_id === undefined ? {} : { parentTaskId: body.parent_task_id }),
          ...(body.data_scope === undefined ? {} : { dataScope: body.data_scope }),
          ...(idempotency === undefined ? {} : { idempotency }),
          ...(body.queue === undefined ? {} : { queue: body.queue }),
          nowMs: Date.now(),
        }),
      );

      return reply.code(result.deduplicated ? 200 : 201).send({ task: result });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Querystring: { status?: string; limit?: string; cursor?: string } }>(
    '/api/v1/tasks',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        const page = parsePage(request.query.limit, request.query.cursor);

        const conditions = [eq(tables.tasks.tenantId, identity.tenantId)];
        if (request.query.status !== undefined && request.query.status.length > 0) {
          conditions.push(eq(tables.tasks.status, request.query.status));
        }
        if (page.cursor !== null) {
          const createdAt = new Date(page.cursor.created_at);
          conditions.push(
            or(
              lt(tables.tasks.createdAt, createdAt),
              and(eq(tables.tasks.createdAt, createdAt), lt(tables.tasks.id, page.cursor.id)),
            )!,
          );
        }

        const rows = await db
          .select()
          .from(tables.tasks)
          .where(and(...conditions))
          .orderBy(desc(tables.tasks.createdAt), desc(tables.tasks.id))
          .limit(page.limit + 1);
        const visible = rows.slice(0, page.limit);

        return {
          tasks: visible.map((task) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            priority: task.priority,
            created_at: task.createdAt.toISOString(),
            started_at: task.startedAt?.toISOString() ?? null,
            finished_at: task.finishedAt?.toISOString() ?? null,
            spent_model_minor: Number(task.spentModelMinor),
          })),
          next_cursor: nextCreatedAtCursor(visible[visible.length - 1], rows.length > page.limit),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const taskRows = await db
        .select()
        .from(tables.tasks)
        .where(
          and(eq(tables.tasks.tenantId, identity.tenantId), eq(tables.tasks.id, request.params.id)),
        )
        .limit(1);

      const task = taskRows[0];
      if (task === undefined) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'task not found' } });
      }

      // The timeline is the task's event slice — the "what actually happened" view (§26.3).
      const events = await db
        .select({
          eventId: tables.events.eventId,
          type: tables.events.eventType,
          occurredAt: tables.events.occurredAt,
          sequence: tables.events.sequence,
          data: tables.events.data,
        })
        .from(tables.events)
        .where(
          and(
            eq(tables.events.tenantId, identity.tenantId),
            eq(tables.events.taskId, request.params.id),
          ),
        )
        .orderBy(tables.events.occurredAt);

      const attempts = await db
        .select()
        .from(tables.taskAttempts)
        .where(
          and(
            eq(tables.taskAttempts.tenantId, identity.tenantId),
            eq(tables.taskAttempts.taskId, request.params.id),
          ),
        )
        .orderBy(desc(tables.taskAttempts.attemptNo));

      // The verification verdict and its individual checks. Before this the console could show
      // "failed" and nothing else: an operator had to read the database to learn which check
      // failed and why, which is the one thing §13.2 exists to make visible.
      const verificationRows = await db
        .select()
        .from(tables.verifications)
        .where(
          and(
            eq(tables.verifications.tenantId, identity.tenantId),
            eq(tables.verifications.taskId, request.params.id),
          ),
        )
        .orderBy(desc(tables.verifications.createdAt))
        .limit(1);
      const verification = verificationRows[0];

      // Whether a rerun can actually produce a valid task. `completion_criteria` has no column of
      // its own, so a row whose stored spec never carried one cannot be rerun: `createTask`
      // requires at least one criterion (§4.4). The console asks here rather than finding out from
      // a 400, and a criterion is never invented to make the button work.
      const criteria = (task.spec as { completion_criteria?: unknown }).completion_criteria;
      const hasCriteria = Array.isArray(criteria) && criteria.length > 0;

      return {
        task: {
          id: task.id,
          title: task.title,
          goal: task.goal,
          status: task.status,
          priority: task.priority,
          created_at: task.createdAt.toISOString(),
          started_at: task.startedAt?.toISOString() ?? null,
          finished_at: task.finishedAt?.toISOString() ?? null,
          spent_model_minor: Number(task.spentModelMinor),
          budget: task.budget,
          /** What the last attempt produced, including the judge's own words when there was one. */
          result: attempts[0]?.result ?? null,
          /**
           * Why a rerun is not offered, or null when it is. `result_unknown` needs reconciliation,
           * not a retry; a row without a completion criterion cannot be rebuilt into a valid task.
           */
          rerun_blocked_reason:
            task.status === 'result_unknown'
              ? '结果未知，需先对账'
              : hasCriteria
                ? null
                : '原任务没有记录完成标准，无法重跑',
        },
        attempts: attempts.map((attempt) => ({
          id: attempt.id,
          attempt_no: attempt.attemptNo,
          status: attempt.status,
          superseded: attempt.superseded,
          started_at: attempt.startedAt?.toISOString() ?? null,
          finished_at: attempt.finishedAt?.toISOString() ?? null,
          error_code: attempt.errorCode,
        })),
        verification:
          verification === undefined
            ? null
            : {
                verification_id: verification.id,
                conclusion: verification.conclusion,
                failure_reason: verification.failureReason,
                verifier_principal_id: verification.verifierPrincipalId,
                created_at: verification.createdAt.toISOString(),
                checks: verification.checks,
                evidence_refs: verification.evidenceRefs,
              },
        timeline: events.map((event) => ({
          event_id: event.eventId,
          type: event.type,
          occurred_at: event.occurredAt.toISOString(),
          sequence: event.sequence,
          data: event.data,
        })),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Task cancellation (§30.4, TK-03/TK-04)
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/tasks/:id/cancel',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const outcome = await withTransaction(pool, async (_tx, client) => {
          const tx = createTx(client);
          return requestCancel(
            tx,
            {
              // Same transaction as the status change: a window where the task reads
              // `cancel_requested` while its sessions still accept tool calls would be a bug.
              suspendSessions: (taskId) =>
                suspendSessionsForTask(tx, identity.tenantId, taskId, 'task cancel requested'),
            },
            {
              tenantId: identity.tenantId,
              taskId: request.params.id,
              requestedBy: identity.userId,
              reason: request.body?.reason ?? 'cancelled by operator',
              nowMs: Date.now(),
            },
          );
        });

        if (outcome.status === 'refused' && outcome.reason === 'not_found') {
          return reply
            .code(404)
            .send({ error: { code: 'VALIDATION_FAILED', message: 'task not found' } });
        }
        return { cancel: outcome };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { outcome?: string; detail?: string; external_operation_id?: string };
  }>('/api/v1/tasks/:id/cancel/ack', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const requested = request.body?.outcome ?? 'cancelled';
      if (requested !== 'cancelled' && requested !== 'result_unknown') {
        throw new ProtocolError('VALIDATION_FAILED', 'outcome must be cancelled or result_unknown');
      }

      const acknowledged = await withTransaction(pool, async (_tx, client) =>
        acknowledgeCancel(createTx(client), {
          tenantId: identity.tenantId,
          taskId: request.params.id,
          acknowledgedBy: identity.userId,
          outcome:
            requested === 'result_unknown'
              ? {
                  status: 'result_unknown',
                  ...(request.body?.external_operation_id === undefined
                    ? {}
                    : { externalOperationId: request.body.external_operation_id }),
                }
              : { status: 'cancelled' },
          nowMs: Date.now(),
          ...(request.body?.detail === undefined ? {} : { detail: request.body.detail }),
        }),
      );

      return { cancel: acknowledged };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Aggregate a parent's subtasks (TK-07). Applying is operator-only and refuses to move the
  // parent while any child is still running.
  app.post<{ Params: { id: string }; Body: { summary?: string } }>(
    '/api/v1/tasks/:id/rollup',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const result = await withTransaction(pool, async (_tx, client) =>
          rollUpSubtasks(createTx(client), {
            tenantId: identity.tenantId,
            parentTaskId: request.params.id,
            nowMs: Date.now(),
            ...(request.body?.summary === undefined ? {} : { summary: request.body.summary }),
          }),
        );
        return { rollup: result };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Who is waiting on what (§12.6, §30.3)
  //
  // The question an operator actually has is not "list the queue" but "what is stuck and on whom".
  // This answers it in one read: every unfinished task, who created it, which agent holds it, and
  // the oldest thing in each waiting state. `oldest_waiting_seconds` is what turns a long queue
  // into a visible problem — a task queued for two days looks identical to one queued for a minute
  // in a list.
  // -------------------------------------------------------------------------
  app.get('/api/v1/waiting', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const nowMs = Date.now();
      const rows = await db
        .select({
          id: tables.tasks.id,
          title: tables.tasks.title,
          status: tables.tasks.status,
          createdBy: tables.tasks.createdBy,
          createdAt: tables.tasks.createdAt,
          queuedAt: tables.tasks.queuedAt,
          startedAt: tables.tasks.startedAt,
          spentModelMinor: tables.tasks.spentModelMinor,
          budget: tables.tasks.budget,
          attemptAgentId: tables.taskAttempts.agentInstanceId,
        })
        .from(tables.tasks)
        .leftJoin(tables.taskAttempts, eq(tables.taskAttempts.id, tables.tasks.currentAttemptId))
        .where(
          and(
            eq(tables.tasks.tenantId, identity.tenantId),
            inArray(tables.tasks.status, [
              'proposed',
              'awaiting_approval',
              'queued',
              'dispatching',
              'running',
              'waiting_tool',
              'waiting_input',
              'verifying',
              'retry_wait',
              'blocked',
              'cancel_requested',
            ]),
          ),
        )
        .orderBy(tables.tasks.createdAt)
        .limit(200);

      const agentIds = [
        ...new Set(rows.map((row) => row.attemptAgentId).filter((id): id is string => id !== null)),
      ];
      const agents =
        agentIds.length === 0
          ? []
          : await db
              .select({ id: tables.agentInstances.id, status: tables.agentInstances.status })
              .from(tables.agentInstances)
              .where(
                and(
                  eq(tables.agentInstances.tenantId, identity.tenantId),
                  inArray(tables.agentInstances.id, agentIds),
                ),
              );
      const agentStatus = new Map(agents.map((agent) => [agent.id, agent.status]));

      const approvals = await db
        .select({ taskId: tables.approvals.taskId, count: sql<string>`count(*)` })
        .from(tables.approvals)
        .where(
          and(
            eq(tables.approvals.tenantId, identity.tenantId),
            eq(tables.approvals.status, 'awaiting_user'),
          ),
        )
        .groupBy(tables.approvals.taskId);
      const awaitingApproval = new Map(approvals.map((row) => [row.taskId, Number(row.count)]));

      const items = rows.map((row) => {
        const since = row.startedAt ?? row.queuedAt ?? row.createdAt;
        const budget = (row.budget ?? {}) as { max_model_cost?: unknown };
        const ceiling = typeof budget.max_model_cost === 'number' ? budget.max_model_cost : null;
        return {
          task_id: row.id,
          title: row.title,
          status: row.status,
          created_by: row.createdBy,
          created_at: row.createdAt.toISOString(),
          agent_instance_id: row.attemptAgentId,
          agent_status:
            row.attemptAgentId === null ? null : (agentStatus.get(row.attemptAgentId) ?? null),
          awaiting_approval: awaitingApproval.get(row.id) ?? 0,
          oldest_waiting_seconds: Math.max(0, Math.round((nowMs - since.getTime()) / 1000)),
          spent_model_minor: Number(row.spentModelMinor),
          budget_minor: ceiling,
        };
      });

      const byStatus: Record<string, number> = {};
      for (const item of items) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;

      return {
        generated_at: new Date(nowMs).toISOString(),
        total: items.length,
        by_status: byStatus,
        /** The single oldest thing, so "what is stuck" needs no arithmetic. */
        oldest: items[0] ?? null,
        items,
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Schedules: the world acting on its own (§12.7)
  // -------------------------------------------------------------------------
  app.get('/api/v1/schedules', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { schedules: await listSchedules(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/schedules/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const schedule = await getSchedule(db, identity.tenantId, request.params.id);
      if (schedule === null) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'schedule not found' } });
      }
      return {
        schedule,
        runs: await listScheduleRuns(db, identity.tenantId, request.params.id),
        // What this schedule is waiting on, so "it has not fired" is never a mystery.
        unfinished: await unfinishedTasksOf(db, identity.tenantId, request.params.id),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      slug?: string;
      title?: string;
      goal?: string;
      completion_criteria?: string[];
      allowed_regions?: string[];
      allowed_capabilities?: string[];
      cron?: string | null;
      interval_minutes?: number | null;
      timezone?: string;
      starts_at?: string | null;
      ends_at?: string | null;
      budget_minor?: number | null;
      daily_budget_minor?: number | null;
      overlap_policy?: OverlapPolicy;
      catch_up?: CatchUpPolicy;
      jitter_seconds?: number;
      remaining_runs?: number | null;
    };
  }>('/api/v1/schedules', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      const nowMs = Date.now();
      const schedule = await withTransaction(pool, async (_tx, client) =>
        createSchedule(createTx(client), {
          tenantId: identity.tenantId,
          slug: body.slug ?? '',
          title: body.title ?? '',
          goal: body.goal ?? '',
          completionCriteria: body.completion_criteria ?? [],
          allowedRegions: body.allowed_regions ?? [],
          allowedCapabilities: body.allowed_capabilities ?? [],
          ...(body.cron === undefined ? {} : { cron: body.cron }),
          ...(body.interval_minutes === undefined
            ? {}
            : { intervalMinutes: body.interval_minutes }),
          ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
          ...(body.starts_at === undefined || body.starts_at === null
            ? {}
            : { startsAt: Date.parse(body.starts_at) }),
          ...(body.ends_at === undefined || body.ends_at === null
            ? {}
            : { endsAt: Date.parse(body.ends_at) }),
          ...(body.budget_minor === undefined ? {} : { budgetMinor: body.budget_minor }),
          ...(body.daily_budget_minor === undefined
            ? {}
            : { dailyBudgetMinor: body.daily_budget_minor }),
          ...(body.overlap_policy === undefined ? {} : { overlapPolicy: body.overlap_policy }),
          ...(body.catch_up === undefined ? {} : { catchUp: body.catch_up }),
          ...(body.jitter_seconds === undefined ? {} : { jitterSeconds: body.jitter_seconds }),
          ...(body.remaining_runs === undefined ? {} : { remainingRuns: body.remaining_runs }),
          createdBy: identity.userId,
          nowMs,
        }),
      );
      return reply.code(201).send({ schedule });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/schedules/:id/pause',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const schedule = await withTransaction(pool, async (_tx, client) =>
          pauseSchedule(createTx(client), {
            tenantId: identity.tenantId,
            scheduleId: request.params.id,
            reason: request.body?.reason ?? '',
            actorId: identity.userId,
            nowMs: Date.now(),
          }),
        );
        return { schedule };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/schedules/:id/resume', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const schedule = await withTransaction(pool, async (_tx, client) =>
        resumeSchedule(createTx(client), {
          tenantId: identity.tenantId,
          scheduleId: request.params.id,
          actorId: identity.userId,
          nowMs: Date.now(),
        }),
      );
      return { schedule };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Approvals (§29.3, §39.4)
  // -------------------------------------------------------------------------
  app.get('/api/v1/approvals', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const rows = await db
        .select()
        .from(tables.approvals)
        .where(
          and(
            eq(tables.approvals.tenantId, identity.tenantId),
            eq(tables.approvals.status, 'awaiting_user'),
          ),
        )
        .orderBy(desc(tables.approvals.createdAt));

      return {
        approvals: rows
          .filter((approval) => canAccessApproval(identity.role, approval.risk))
          .map((approval) => ({
            approval_id: approval.id,
            task_id: approval.taskId,
            capability: approval.capabilityName,
            risk: approval.risk,
            preview: approval.preview,
            proposal_hash: approval.proposalHash,
            expires_at: approval.expiresAt.toISOString(),
            status: approval.status,
          })),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { proposal_hash?: string; decision?: 'approve' | 'reject'; reason?: string };
  }>('/api/v1/approvals/:id/decide', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      const decision = request.body?.decision;
      if (decision !== 'approve' && decision !== 'reject') {
        return fail(
          reply,
          new ProtocolError('VALIDATION_FAILED', 'decision must be approve or reject'),
        );
      }

      await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const [approval] = await tx
          .select({ risk: tables.approvals.risk })
          .from(tables.approvals)
          .where(
            and(
              eq(tables.approvals.tenantId, identity.tenantId),
              eq(tables.approvals.id, request.params.id),
            ),
          )
          .limit(1);
        if (approval === undefined) {
          throw new ProtocolError('APPROVAL_MISSING', 'no such approval');
        }
        assertApprovalDecisionAllowed(identity.role, approval.risk);
        await decideApproval(tx, {
          tenantId: identity.tenantId,
          approvalId: request.params.id,
          decision,
          decidedBy: identity.userId,
          ...(request.body?.proposal_hash === undefined
            ? {}
            : { proposalHash: request.body.proposal_hash }),
          nowMs: Date.now(),
        });
      });

      return { ok: true, decision };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // A single approval, re-read from the server. The list is a summary; the decision screen
  // must not approve from a cached preview (§39.4 "预览详情从服务端重新获取").
  app.get<{ Params: { id: string } }>('/api/v1/approvals/:id', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const [approval] = await db
        .select()
        .from(tables.approvals)
        .where(
          and(
            eq(tables.approvals.tenantId, identity.tenantId),
            eq(tables.approvals.id, request.params.id),
          ),
        )
        .limit(1);
      if (approval === undefined) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'approval not found' } });
      }
      assertApprovalAccess(identity.role, approval.risk);
      return {
        approval: {
          approval_id: approval.id,
          task_id: approval.taskId,
          task_attempt_id: approval.taskAttemptId,
          capability: approval.capabilityName,
          risk: approval.risk,
          preview: approval.preview,
          proposal_hash: approval.proposalHash,
          expires_at: approval.expiresAt.toISOString(),
          status: approval.status,
          version: approval.version,
        },
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/approvals/:id/revoke',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const revoked = await withTransaction(pool, async (_tx, client) => {
          const tx = createTx(client);
          const [approval] = await tx
            .select({ risk: tables.approvals.risk })
            .from(tables.approvals)
            .where(
              and(
                eq(tables.approvals.tenantId, identity.tenantId),
                eq(tables.approvals.id, request.params.id),
              ),
            )
            .limit(1);
          if (approval !== undefined) assertApprovalAccess(identity.role, approval.risk);
          return revokeApproval(tx, {
            tenantId: identity.tenantId,
            approvalId: request.params.id,
            actorId: identity.userId,
            reason: request.body?.reason ?? 'revoked by operator',
            nowMs: Date.now(),
          });
        });
        if (!revoked) {
          return reply.code(409).send({
            error: {
              code: 'VALIDATION_FAILED',
              message: 'approval is missing or no longer revocable',
            },
          });
        }
        return { revoked: true, approval_id: request.params.id };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Vault (§23, §49.7) — metadata only; there is no route that returns material
  // -------------------------------------------------------------------------
  app.get('/api/v1/vault/secrets', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { secrets: await listSecrets(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { name?: string; material?: string; scopes?: string[] } }>(
    '/api/v1/vault/secrets',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');

        const name = request.body?.name?.trim() ?? '';
        const material = request.body?.material ?? '';
        if (name.length === 0 || material.length === 0) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'name and material are required'),
          );
        }

        const secret = await db.transaction(async (tx) =>
          createSecret(
            tx,
            { provider: vault },
            {
              tenantId: identity.tenantId,
              name,
              material,
              ...(request.body?.scopes === undefined ? {} : { scopes: request.body.scopes }),
              actorId: identity.userId,
              nowMs: Date.now(),
            },
          ),
        );

        return reply.code(201).send({ secret });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { material?: string } }>(
    '/api/v1/vault/secrets/:id/rotate',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const material = request.body?.material ?? '';
        if (material.length === 0) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'material is required'));
        }

        const secret = await db.transaction(async (tx) =>
          rotateSecret(
            tx,
            { provider: vault },
            {
              tenantId: identity.tenantId,
              secretId: request.params.id,
              material,
              actorId: identity.userId,
              nowMs: Date.now(),
            },
          ),
        );

        return { secret };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/vault/secrets/:id/revoke',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');

        const secret = await db.transaction(async (tx) =>
          revokeSecret(
            tx,
            { provider: vault },
            {
              tenantId: identity.tenantId,
              secretId: request.params.id,
              actorId: identity.userId,
              reason: request.body?.reason ?? 'revoked by user',
              nowMs: Date.now(),
            },
          ),
        );

        return { secret };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Model API connection (§9, §23.1)
  // -------------------------------------------------------------------------
  app.post<{
    Body: {
      slug?: string;
      display_name?: string;
      base_url?: string;
      model?: string;
      models?: string[];
      api_key?: string;
      max_sensitivity?: Sensitivity;
      max_context_tokens?: number;
      max_output_tokens?: number;
      price_per_1k_input?: number | null;
      price_per_1k_output?: number | null;
    };
  }>('/api/v1/models/providers', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'owner');
      const body = request.body ?? {};
      const result = await withTransaction(pool, async (_tx, client) =>
        connectModelProvider(createTx(client), vault, {
          tenantId: identity.tenantId,
          actorId: identity.userId,
          slug: body.slug ?? '',
          displayName: body.display_name ?? '',
          baseUrl: body.base_url ?? '',
          model: body.model ?? '',
          ...(Array.isArray(body.models) ? { models: body.models } : {}),
          apiKey: body.api_key ?? '',
          maxSensitivity: body.max_sensitivity ?? 'internal',
          ...(typeof body.max_context_tokens === 'number'
            ? { maxContextTokens: body.max_context_tokens }
            : {}),
          ...(typeof body.max_output_tokens === 'number'
            ? { maxOutputTokens: body.max_output_tokens }
            : {}),
          ...(body.price_per_1k_input === undefined
            ? {}
            : { pricePer1kInput: body.price_per_1k_input }),
          ...(body.price_per_1k_output === undefined
            ? {}
            : { pricePer1kOutput: body.price_per_1k_output }),
        }),
      );
      return reply.code(201).send(result);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { slug: string } }>(
    '/api/v1/models/providers/:slug/test',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const result = await probeModelProvider(
          db,
          vault,
          identity.tenantId,
          request.params.slug,
          config.models.provider,
        );
        return result;
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { slug: string } }>(
    '/api/v1/models/providers/:slug/disable',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        return { provider: await disableModelProvider(db, identity.tenantId, request.params.slug) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id/grants', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { grants: await grantsForTask(db, identity.tenantId, request.params.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Route a profile at a different model of the same provider.
   *
   * The provider records every model it serves, but a profile has one primary route; without this
   * the other models are listed and unreachable.
   */
  app.post<{
    Params: { slug: string };
    Body: { provider_slug?: string; model?: string };
  }>('/api/v1/models/profiles/:slug/model', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'owner');
      const body = request.body ?? {};
      if (typeof body.provider_slug !== 'string' || body.provider_slug.trim().length === 0) {
        throw new ProtocolError('VALIDATION_FAILED', 'provider_slug is required');
      }
      if (typeof body.model !== 'string' || body.model.trim().length === 0) {
        throw new ProtocolError('VALIDATION_FAILED', 'model is required');
      }
      const profile = await withTransaction(pool, async (_tx, client) =>
        switchProfileModel(createTx(client), {
          tenantId: identity.tenantId,
          profileSlug: request.params.slug,
          providerSlug: body.provider_slug!,
          model: body.model!,
        }),
      );
      return { profile };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Simulated high-risk actions (§35.9) — development and staging only
  // -------------------------------------------------------------------------
  if (!config.isProduction) {
    app.post<{
      Body: {
        capability?: string;
        parameters?: Record<string, unknown>;
        preview?: Record<string, unknown>;
        task_id?: string;
      };
    }>('/api/v1/simulations/high-risk/prepare', async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const capability = request.body?.capability;
        if (
          capability !== 'payment.recharge.execute.v1' &&
          capability !== 'server.service.restart.v1'
        ) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'unknown simulated capability'),
          );
        }
        const parameters = request.body?.parameters ?? {};
        const preview = request.body?.preview ?? {};
        if (Object.keys(parameters).length === 0 || Object.keys(preview).length === 0) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'parameters and preview are required'),
          );
        }

        const entry = await simulationEntry(db, vault, identity.tenantId, Date.now);
        const nowMs = Date.now();
        // Bound to a const: inside the transaction closure a `let` would stay `string | undefined`
        // for the type checker, and the id must be the same value the response reports.
        const taskId = request.body?.task_id ?? newId();
        const isNewTask = request.body?.task_id === undefined;

        if (isNewTask) {
          await db.transaction(async (tx) => {
            await tx.insert(tables.tasks).values({
              id: taskId,
              tenantId: identity.tenantId,
              title: `${capability} (simulated)`,
              goal: 'Simulated high-risk action: prepare, approve, execute, verify.',
              createdBy: identity.userId,
              spec: { capability, parameters },
              status: 'awaiting_approval',
              priority: 2,
            });
            await tx.insert(tables.taskAttempts).values({
              id: newId(),
              tenantId: identity.tenantId,
              taskId,
              attemptNo: 1,
              status: 'running',
              startedAt: new Date(nowMs),
            });
          });
        }

        const attempt = await db
          .select()
          .from(tables.taskAttempts)
          .where(
            and(
              eq(tables.taskAttempts.tenantId, identity.tenantId),
              eq(tables.taskAttempts.taskId, taskId),
            ),
          );

        const attemptId = attempt[0]?.id ?? newId();
        const prepared = await prepareHighRiskAction(entry.deps, {
          tenantId: identity.tenantId,
          taskId,
          attemptId,
          capability,
          targetService: CAPABILITY_TARGETS[capability],
          preview,
          parameters,
          requestedBy: 'agent:simulation',
        });

        return reply.code(201).send({
          approval_id: prepared.approvalId,
          proposal_hash: prepared.proposalHash,
          expires_at: prepared.expiresAt,
          task_id: taskId,
          attempt_id: attemptId,
        });
      } catch (err) {
        return fail(reply, err);
      }
    });

    app.post<{
      Body: {
        approval_id?: string;
        capability?: string;
        parameters?: Record<string, unknown>;
      };
    }>('/api/v1/simulations/high-risk/execute', async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const capability = request.body?.capability;
        if (
          capability !== 'payment.recharge.execute.v1' &&
          capability !== 'server.service.restart.v1'
        ) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'unknown simulated capability'),
          );
        }
        const approvalId = request.body?.approval_id;
        const parameters = request.body?.parameters ?? {};
        if (approvalId === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'approval_id is required'));
        }

        const entry = await simulationEntry(db, vault, identity.tenantId, Date.now);
        const result = await executeHighRiskAction(entry.deps, {
          tenantId: identity.tenantId,
          approvalId,
          capability,
          parameters,
          secretId:
            capability === 'payment.recharge.execute.v1'
              ? entry.paymentSecretId
              : entry.restartSecretId,
          executedBy: 'system:executor',
          verifiedBy: 'system:verifier',
        });

        return result;
      } catch (err) {
        return fail(reply, err);
      }
    });

    app.post<{ Body: { task_id?: string; attempt_id?: string; external_id?: string } }>(
      '/api/v1/simulations/high-risk/reconcile',
      async (request, reply) => {
        try {
          const identity = requireIdentity(await identityOf(request));
          requireRole(identity, 'operator');

          const taskId = request.body?.task_id;
          const attemptId = request.body?.attempt_id;
          const externalId = request.body?.external_id;
          if (taskId === undefined || attemptId === undefined || externalId === undefined) {
            return fail(
              reply,
              new ProtocolError(
                'VALIDATION_FAILED',
                'task_id, attempt_id and external_id are required',
              ),
            );
          }

          const entry = await simulationEntry(db, vault, identity.tenantId, Date.now);
          return await reconcileHighRiskAction(entry.deps, {
            tenantId: identity.tenantId,
            taskId,
            attemptId,
            externalId,
          });
        } catch (err) {
          return fail(reply, err);
        }
      },
    );
  }

  // -------------------------------------------------------------------------
  // Global control (§4.10, §47.10)
  // -------------------------------------------------------------------------
  app.get('/api/v1/control', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const state = await withTransaction(pool, async (_tx, client) =>
        readGlobalStop(createTx(client), identity.tenantId),
      );
      return { stop: state };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { reason?: string } }>('/api/v1/control/stop', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      let suspendedSessions = 0;
      await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const store = new EventStore(tx);
        await stopWorld(
          tx,
          async (data): Promise<EventEnvelope> => {
            const result = await store.append(
              {
                tenant_id: identity.tenantId,
                event_type: 'control.global_paused',
                occurred_at: new Date().toISOString(),
                received_at: new Date().toISOString(),
                source: { kind: 'user', id: identity.userId },
                subject: { kind: 'world', id: identity.tenantId },
                data,
                principal_id: identity.userId,
                sensitivity: 'internal',
              },
              newId(),
            );
            return result.envelope;
          },
          {
            tenantId: identity.tenantId,
            principalId: identity.userId,
            reason: request.body?.reason ?? 'stopped by user',
            occurredAt: new Date().toISOString(),
          },
        );
        suspendedSessions = await suspendAllSessions(
          tx,
          identity.tenantId,
          request.body?.reason ?? 'global stop',
        );
      });

      return { ok: true, stopped: true, suspended_sessions: suspendedSessions };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { reason?: string } }>('/api/v1/control/resume', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');

      await withTransaction(pool, async (_tx, client) => {
        const tx = createTx(client);
        const store = new EventStore(tx);
        await resumeWorld(
          tx,
          async (data): Promise<EventEnvelope> => {
            const result = await store.append(
              {
                tenant_id: identity.tenantId,
                event_type: 'control.global_resumed',
                occurred_at: new Date().toISOString(),
                received_at: new Date().toISOString(),
                source: { kind: 'user', id: identity.userId },
                subject: { kind: 'world', id: identity.tenantId },
                data,
                principal_id: identity.userId,
              },
              newId(),
            );
            return result.envelope;
          },
          {
            tenantId: identity.tenantId,
            principalId: identity.userId,
            reason: request.body?.reason ?? 'resumed by user',
            occurredAt: new Date().toISOString(),
          },
        );
      });

      return { ok: true, stopped: false };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** The gate every future dispatch path calls (§4.10). Exposed so the UI can show a refusal. */
  app.get('/api/v1/control/may-start-work', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      await withTransaction(pool, async (_tx, client) =>
        assertMayStartWork(createTx(client), identity.tenantId),
      );
      return { allowed: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Regions detail
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>('/api/v1/regions/:id/tasks', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { tasks: await tasksInRegion(db, identity.tenantId, request.params.id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Region drain and retirement (RG-09). Draining is a state: once set, `enterRegion` refuses,
  // so the UI cannot keep admitting work while the operator finishes what is in flight.
  app.get<{ Params: { id: string } }>('/api/v1/regions/:id/drain', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const report = await withTransaction(pool, async (_tx, client) =>
        drainStatus(createTx(client), {
          tenantId: identity.tenantId,
          regionId: request.params.id,
          nowMs: Date.now(),
        }),
      );
      return { drain: report };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/regions/:id/drain',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const started = await withTransaction(pool, async (_tx, client) =>
          beginDrain(createTx(client), {
            tenantId: identity.tenantId,
            regionId: request.params.id,
            requestedBy: identity.userId,
            reason: request.body?.reason ?? 'drain requested by operator',
            nowMs: Date.now(),
          }),
        );
        return { drain: started };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/regions/:id/drain/complete',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const report = await withTransaction(pool, async (_tx, client) =>
          completeDrain(createTx(client), {
            tenantId: identity.tenantId,
            regionId: request.params.id,
            requestedBy: identity.userId,
            nowMs: Date.now(),
          }),
        );
        return { drain: report };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/regions/:id/drain/cancel',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const reopened = await withTransaction(pool, async (_tx, client) =>
          cancelDrain(createTx(client), {
            tenantId: identity.tenantId,
            regionId: request.params.id,
            requestedBy: identity.userId,
            reason: request.body?.reason ?? 'drain cancelled by operator',
            nowMs: Date.now(),
          }),
        );
        return { drain: reopened };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Information regions (§22, §13.4): news, discovery, review & optimisation
  // -------------------------------------------------------------------------
  app.get('/api/v1/news/sources', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { sources: await listSources(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { name?: string; url?: string; topics?: string[]; timezone?: string } }>(
    '/api/v1/news/sources',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const name = request.body?.name?.trim() ?? '';
        const url = request.body?.url?.trim() ?? '';
        if (name.length === 0 || url.length === 0) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'name and url are required'));
        }

        const source = await db.transaction(async (tx) =>
          addSource(tx, {
            tenantId: identity.tenantId,
            name,
            url,
            ...(request.body?.topics === undefined ? {} : { topics: request.body.topics }),
            ...(request.body?.timezone === undefined ? {} : { timezone: request.body.timezone }),
          }),
        );
        return reply.code(201).send({ source });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post('/api/v1/news/cycle', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      // Only the demo connector exists in this build; a real feed connector is declared
      // unverified in the execution record (§22.4).
      const report = await runNewsCycle(db, {
        tenantId: identity.tenantId,
        connectorFor: () => createDemoConnector(),
        nowMs: Date.now(),
      });
      return report;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/news/digest', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      return await deliverDigest(db, {
        tenantId: identity.tenantId,
        timezone: 'Asia/Shanghai',
        nowMs: Date.now(),
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/news/digests', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { digests: await listDigests(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/discovery/candidates', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      const rows = await db
        .select({
          id: tables.newsItems.id,
          source_name: tables.newsSources.name,
          url: tables.newsItems.url,
          title: tables.newsItems.title,
          excerpt: tables.newsItems.excerpt,
          published_at: tables.newsItems.publishedAt,
        })
        .from(tables.newsItems)
        .innerJoin(tables.newsSources, eq(tables.newsSources.id, tables.newsItems.sourceId))
        .where(eq(tables.newsItems.tenantId, identity.tenantId))
        .orderBy(desc(tables.newsItems.publishedAt))
        .limit(50);

      return {
        candidates: candidatesFromNews(
          rows.map((row) => ({
            id: row.id,
            source_name: row.source_name,
            url: row.url,
            title: row.title,
            excerpt: row.excerpt,
            published_at: row.published_at.toISOString(),
          })),
        ),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/discovery/queries', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { queries: await listDiscoveryQueries(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: {
      name?: string;
      goal?: string;
      topics?: string[];
      techStack?: string[];
      deployment?: string;
      resourceLimit?: string;
      licensePreference?: string[];
      exclusions?: string[];
      sources?: ('github' | 'gitee' | 'npm')[];
    };
  }>('/api/v1/discovery/queries', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (!body.name || !body.goal) {
        return fail(reply, new ProtocolError('VALIDATION_FAILED', 'name and goal are required'));
      }
      const query = await db.transaction(async (tx) =>
        saveDiscoveryQuery(tx, {
          tenantId: identity.tenantId,
          name: body.name!,
          goal: body.goal!,
          ...(body.topics === undefined ? {} : { topics: body.topics }),
          ...(body.techStack === undefined ? {} : { techStack: body.techStack }),
          ...(body.deployment === undefined ? {} : { deployment: body.deployment }),
          ...(body.resourceLimit === undefined ? {} : { resourceLimit: body.resourceLimit }),
          ...(body.licensePreference === undefined
            ? {}
            : { licensePreference: body.licensePreference }),
          ...(body.exclusions === undefined ? {} : { exclusions: body.exclusions }),
          ...(body.sources === undefined ? {} : { sources: body.sources }),
        }),
      );
      return reply.code(201).send({ query });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/discovery/queries/:id/candidates',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        return {
          candidates: await listDiscoveryCandidates(db, identity.tenantId, request.params.id),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { limit?: number } }>(
    '/api/v1/discovery/queries/:id/search',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const limit = request.body?.limit ?? 5;
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'limit must be an integer from 1 to 20'),
          );
        }
        const result = await searchAndEvaluateDiscoveryQuery(
          db,
          new PublicProjectSearcher(),
          new PublicRepositoryReader(),
          { tenantId: identity.tenantId, queryId: request.params.id, limit },
        );
        return reply.code(201).send(result);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { repoUrl?: string } }>(
    '/api/v1/discovery/queries/:id/evaluate',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        if (request.body?.repoUrl === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'repoUrl is required'));
        }
        const result = await evaluateRepository(db, new PublicRepositoryReader(), {
          tenantId: identity.tenantId,
          queryId: request.params.id,
          repoUrl: request.body.repoUrl,
        });
        return reply.code(201).send(result);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get('/api/v1/replica/specs', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { specs: await listReplicaSpecs(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: { proposalId?: string; name?: string } }>(
    '/api/v1/replica/specs/sample',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const spec = await db.transaction(async (tx) =>
          createReplicaSpec(tx, {
            tenantId: identity.tenantId,
            ...(request.body?.proposalId === undefined
              ? {}
              : { proposalId: request.body.proposalId }),
            name: request.body?.name ?? 'Bounded text slug compatibility provider',
            goal: 'Convert bounded text into a stable lowercase URL slug',
            capability: 'text.slug.v1',
            inputs: { text: 'string <= 4096 chars', maxLength: 'integer 1..64' },
            outputs: { slug: 'lowercase ASCII words joined by hyphens' },
            nonGoals: ['no network', 'no production writes', 'no upstream source reuse'],
            compatibility: ['same fixtures', 'same empty-input failure', 'idempotent output'],
            resourceLimits: { maxInputChars: 4096, maxOutputChars: 64, timeoutMs: 1000 },
            dataBoundary: 'synthetic strings only; no user data',
            licenseReview: {
              source: 'public behaviour contract',
              decision: 'clean_room_public_contract',
              restrictions: ['no source', 'no assets', 'no trademarks'],
            },
            acceptance: [
              'identical fixtures',
              'independent verification',
              'canary <=25%',
              'rollback retained',
            ],
            necessityEvidence: [
              {
                candidate: 'existing capability catalogue',
                failure: 'no text.slug.v1 provider exists',
                evidence: 'region:catalog',
              },
            ],
            createdBy: 'agent:replica-builder',
          }),
        );
        return reply.code(201).send({ spec });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  const replicaStage = async (
    specId: string,
    identity: SessionIdentity,
    actorId: string,
    run: (tx: Tx, input: { tenantId: string; specId: string; actorId: string }) => Promise<unknown>,
  ) => db.transaction(async (tx) => run(tx, { tenantId: identity.tenantId, specId, actorId }));

  app.post<{ Params: { id: string } }>(
    '/api/v1/replica/specs/:id/review',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            'agent:license-reviewer',
            reviewReplicaSafety,
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/replica/specs/:id/sandbox',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            'agent:replica-builder',
            runReplicaSandbox,
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/replica/specs/:id/compare',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            'agent:contract-runner',
            compareReplicaContract,
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/replica/specs/:id/verify',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            'agent:independent-verifier',
            independentlyVerifyReplica,
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/replica/specs/:id/approve',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            `user:${identity.userId}`,
            approveReplica,
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { percent?: number } }>(
    '/api/v1/replica/specs/:id/canary',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const percent = request.body?.percent ?? 10;
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            `user:${identity.userId}`,
            (tx, input) => canaryReplica(tx, { ...input, percent }),
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/v1/replica/specs/:id/rollback',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const reason = request.body?.reason ?? '';
        return {
          spec: await replicaStage(
            request.params.id,
            identity,
            `user:${identity.userId}`,
            (tx, input) => rollbackReplica(tx, { ...input, reason }),
          ),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get('/api/v1/discovery/proposals', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { proposals: await listProjectProposals(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Proposal scores are produced only by the saved-query evidence pipeline above.

  app.post<{ Params: { id: string } }>(
    '/api/v1/discovery/proposals/:id/approve',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const handoff = await db.transaction(async (tx) =>
          approveProjectProposal(tx, {
            tenantId: identity.tenantId,
            proposalId: request.params.id,
            approvedBy: identity.userId,
          }),
        );
        return { ok: true, handoff };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/discovery/proposals/:id/reject',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        await db.transaction(async (tx) =>
          rejectProjectProposal(tx, { tenantId: identity.tenantId, proposalId: request.params.id }),
        );
        return { ok: true };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Querystring: { days?: string } }>(
    '/api/v1/optimization/metrics',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        const days = Math.min(30, Math.max(1, Number(request.query.days ?? '1') || 1));
        const nowMs = Date.now();
        return await collectMetrics(db, {
          tenantId: identity.tenantId,
          sinceMs: nowMs - days * 24 * 60 * 60_000,
          nowMs,
        });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  const optimizationListHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { proposals: await listOptimizationProposals(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.get('/api/v1/optimization/proposals', optimizationListHandler);
  app.get('/api/v1/optimizations/proposals', optimizationListHandler);

  const optimizationProposeHandler = async (
    request: FastifyRequest<{
      Body: {
        area?: string;
        title?: string;
        rootCause?: string;
        summary?: string;
        sampleTaskIds?: string[];
        proposedChange?: Record<string, unknown>;
        regressionTest?: { name: string; description: string; sample_task_ids: string[] };
        rollback?: { steps: string[]; verified_by: string };
      };
    }>,
    reply: FastifyReply,
  ) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const body = request.body ?? {};
      if (
        !body.area ||
        !body.title ||
        !body.rootCause ||
        !body.summary ||
        !body.regressionTest ||
        !body.rollback
      ) {
        return fail(
          reply,
          new ProtocolError(
            'VALIDATION_FAILED',
            'area, title, rootCause, summary, regressionTest and rollback are required',
          ),
        );
      }

      const metrics = await collectMetrics(db, {
        tenantId: identity.tenantId,
        sinceMs: Date.now() - 24 * 60 * 60_000,
        nowMs: Date.now(),
      });

      const proposal = await db.transaction(async (tx) =>
        proposeOptimization(tx, {
          tenantId: identity.tenantId,
          area: body.area as Parameters<typeof proposeOptimization>[1]['area'],
          title: body.title!,
          rootCause: body.rootCause as Parameters<typeof proposeOptimization>[1]['rootCause'],
          summary: body.summary!,
          evidence: {
            metrics: metrics as unknown as Record<string, unknown>,
            sample_task_ids: body.sampleTaskIds ?? [],
          },
          proposedChange: body.proposedChange ?? {},
          regressionTest: body.regressionTest!,
          rollback: body.rollback!,
          raisedBy: 'agent:optimiser',
        }),
      );

      return reply.code(201).send({ proposal });
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.post('/api/v1/optimization/proposals', optimizationProposeHandler);
  app.post('/api/v1/optimizations/proposals', optimizationProposeHandler);

  const optimizationApproveHandler = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const proposal = await db.transaction(async (tx) =>
        approveOptimization(tx, {
          tenantId: identity.tenantId,
          proposalId: request.params.id,
          approvedBy: identity.userId,
          nowMs: Date.now(),
        }),
      );
      return { proposal };
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.post('/api/v1/optimization/proposals/:id/approve', optimizationApproveHandler);
  app.post('/api/v1/optimizations/proposals/:id/approve', optimizationApproveHandler);

  const optimizationCanaryHandler = async (
    request: FastifyRequest<{ Params: { id: string }; Body: { percent?: number } }>,
    reply: FastifyReply,
  ) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const percent = Number(request.body?.percent ?? 0);
      const proposal = await db.transaction(async (tx) =>
        setCanary(tx, {
          tenantId: identity.tenantId,
          proposalId: request.params.id,
          percent,
          nowMs: Date.now(),
        }),
      );
      return { proposal };
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.post('/api/v1/optimization/proposals/:id/canary', optimizationCanaryHandler);
  app.post('/api/v1/optimizations/proposals/:id/canary', optimizationCanaryHandler);

  const optimizationApplyHandler = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const proposal = await db.transaction(async (tx) =>
        applyOptimization(tx, {
          tenantId: identity.tenantId,
          proposalId: request.params.id,
          nowMs: Date.now(),
        }),
      );
      return { proposal };
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.post('/api/v1/optimization/proposals/:id/apply', optimizationApplyHandler);
  app.post('/api/v1/optimizations/proposals/:id/apply', optimizationApplyHandler);

  const optimizationRollbackHandler = async (
    request: FastifyRequest<{ Params: { id: string }; Body: { reason?: string } }>,
    reply: FastifyReply,
  ) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const proposal = await db.transaction(async (tx) =>
        rollbackOptimization(tx, {
          tenantId: identity.tenantId,
          proposalId: request.params.id,
          reason: request.body?.reason ?? 'rolled back by user',
          nowMs: Date.now(),
        }),
      );
      return { proposal };
    } catch (err) {
      return fail(reply, err);
    }
  };
  app.post('/api/v1/optimization/proposals/:id/rollback', optimizationRollbackHandler);
  app.post('/api/v1/optimizations/proposals/:id/rollback', optimizationRollbackHandler);

  app.post<{ Body: { taskId?: string; kind?: string; note?: string } }>(
    '/api/v1/feedback',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const taskId = request.body?.taskId;
        const kind = request.body?.kind;
        const note = request.body?.note ?? '';
        if (taskId === undefined || kind === undefined) {
          return fail(
            reply,
            new ProtocolError('VALIDATION_FAILED', 'taskId and kind are required'),
          );
        }

        const feedback = await db.transaction(async (tx) =>
          recordFeedback(tx, {
            tenantId: identity.tenantId,
            taskId,
            kind: kind as Parameters<typeof recordFeedback>[1]['kind'],
            note,
            createdBy: `user:${identity.userId}`,
          }),
        );
        return reply.code(201).send({ feedback });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get('/api/v1/feedback', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { feedback: await listFeedback(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Region creation (§22.1, §22.2, §49.15)
  // -------------------------------------------------------------------------
  app.get('/api/v1/creator/blueprints', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { blueprints: await listBlueprints(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/creator/packages', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { packages: await listPackages(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Body: Partial<Parameters<typeof createBlueprint>[1]> & { tenantId?: never } }>(
    '/api/v1/creator/blueprints',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const body = request.body ?? {};

        const created = await db.transaction(async (tx) =>
          createBlueprint(tx, {
            ...(body as Omit<Parameters<typeof createBlueprint>[1], 'tenantId' | 'createdBy'>),
            tenantId: identity.tenantId,
            createdBy: `user:${identity.userId}`,
          }),
        );

        // The similarity answer is part of the response: creating a duplicate must be a choice.
        const similar = await findSimilar(db, {
          tenantId: identity.tenantId,
          slug: created.slug,
          regionKind: created.region_kind,
          capabilities: created.capabilities,
        });

        return reply.code(201).send({ blueprint: created, similar });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/blueprints/:id/approve',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const blueprint = await db.transaction(async (tx) =>
          transitionBlueprint(tx, {
            tenantId: identity.tenantId,
            blueprintId: request.params.id,
            to: 'approved',
          }),
        );
        return { blueprint };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/blueprints/:id/package',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const [row] = await db
          .select()
          .from(tables.regionBlueprints)
          .where(
            and(
              eq(tables.regionBlueprints.id, request.params.id),
              eq(tables.regionBlueprints.tenantId, identity.tenantId),
            ),
          );
        if (row === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'no such blueprint'));
        }

        const candidates = Array.isArray(row.providerCandidates)
          ? (row.providerCandidates as { name: string; source: string }[])
          : [];

        const pkg = await db.transaction(async (tx) =>
          generatePackage(tx, {
            tenantId: identity.tenantId,
            blueprintId: request.params.id,
            adapters: candidates.map((candidate) => ({
              name: candidate.name,
              source: candidate.source,
            })),
          }),
        );

        return reply.code(201).send({ package: pkg });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/packages/:id/sandbox',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');

        const [row] = await db
          .select()
          .from(tables.regionPackages)
          .where(
            and(
              eq(tables.regionPackages.id, request.params.id),
              eq(tables.regionPackages.tenantId, identity.tenantId),
            ),
          );
        if (row === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'no such package'));
        }

        const manifest = row.manifest as { adapters?: { name: string }[] };
        const adapters = (manifest.adapters ?? []).map(
          (adapter) => new DemoRegionAdapter(adapter.name),
        );

        const report = await runSandbox(db, {
          tenantId: identity.tenantId,
          packageId: request.params.id,
          adapters,
          nowMs: Date.now(),
        });

        return report;
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/creator/packages/:id/sandbox',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        return { report: await latestSandboxReport(db, identity.tenantId, request.params.id) };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/blueprints/:id/canary',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const result = await db.transaction(async (tx) =>
          promoteToCanary(tx, { tenantId: identity.tenantId, blueprintId: request.params.id }),
        );
        return result;
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/blueprints/:id/activate',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        return await db.transaction(async (tx) =>
          activate(tx, {
            tenantId: identity.tenantId,
            blueprintId: request.params.id,
            requestedBy: identity.userId,
          }),
        );
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/creator/blueprints/:id/retire',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const blueprint = await db.transaction(async (tx) =>
          retire(tx, { tenantId: identity.tenantId, blueprintId: request.params.id }),
        );
        return { blueprint };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Devices and domain regions (§35.12, §49.19–21)
  // -------------------------------------------------------------------------
  app.get('/api/v1/devices', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { devices: await listDeviceViews(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Body: { name?: string; platform?: string; channel?: string; appVersion?: string };
  }>('/api/v1/devices', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const name = request.body?.name?.trim() ?? '';
      const platform = request.body?.platform ?? 'android';
      const channel = request.body?.channel ?? 'app';
      if (name.length === 0) {
        return fail(reply, new ProtocolError('VALIDATION_FAILED', 'a device needs a name'));
      }

      const device = await db.transaction(async (tx) =>
        registerDevice(tx, {
          tenantId: identity.tenantId,
          name,
          platform: platform as Parameters<typeof registerDevice>[1]['platform'],
          channel: channel as Parameters<typeof registerDevice>[1]['channel'],
          ...(request.body?.appVersion === undefined
            ? {}
            : { appVersion: request.body.appVersion }),
        }),
      );
      return reply.code(201).send({ device });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { channel?: 'app' | 'adb'; state?: string } }>(
    '/api/v1/devices/:id/health',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const channel = request.body?.channel === 'adb' ? 'adb' : 'app';
        const state = request.body?.state ?? 'unknown';
        const device = await db.transaction(async (tx) =>
          reportHealth(tx, {
            tenantId: identity.tenantId,
            deviceId: request.params.id,
            channel,
            state: state as Parameters<typeof reportHealth>[1]['state'],
            nowMs: Date.now(),
          }),
        );
        return { device };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/devices/:id/authorisations',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        return {
          authorisations: await listAuthorisations(db, identity.tenantId, request.params.id),
        };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { source?: string; grant?: boolean } }>(
    '/api/v1/devices/:id/authorisations',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const source = request.body?.source;
        if (source === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'source is required'));
        }
        const typed = source as Parameters<typeof grantSource>[1]['source'];

        const result =
          request.body?.grant === true
            ? await db.transaction(async (tx) =>
                grantSource(tx, {
                  tenantId: identity.tenantId,
                  deviceId: request.params.id,
                  source: typed,
                  grantedBy: `user:${identity.userId}`,
                  nowMs: Date.now(),
                }),
              )
            : await db.transaction(async (tx) => {
                await revokeSource(tx, {
                  tenantId: identity.tenantId,
                  deviceId: request.params.id,
                  source: typed,
                  nowMs: Date.now(),
                });
                return { device_id: request.params.id, source: typed, granted: false };
              });

        return { authorisation: result };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { source?: string } }>(
    '/api/v1/devices/:id/collect',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        const source = request.body?.source;
        if (source === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'source is required'));
        }

        // No device is attached in this build: the simulated connector labels every payload.
        const result = await db.transaction(async (tx) =>
          collectDeviceObservation(tx, {
            tenantId: identity.tenantId,
            deviceId: request.params.id,
            source: source as Parameters<typeof collectDeviceObservation>[1]['source'],
            connector: new SimulatedDeviceConnector(),
            nowMs: Date.now(),
          }),
        );
        return result;
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/devices/:id/revoke', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'owner');
      const device = await db.transaction(async (tx) =>
        revokeDevice(tx, {
          tenantId: identity.tenantId,
          deviceId: request.params.id,
          nowMs: Date.now(),
        }),
      );
      return { device };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Demonstration endpoints for the domain regions.
   *
   * They run the real adapters (quant backtest, commerce read/write policy, media workspace) so the
   * behaviour is observable from the console. A deployed region would expose these capabilities
   * through the tool gateway instead; the adapters are the same.
   */
  app.post<{ Body: { fast?: number; slow?: number; bars?: number } }>(
    '/api/v1/domains/quant/backtest',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'operator');
        void identity;

        const input = {
          datasetVersion: 'candles-2026-12-01@1',
          strategyVersion: 'sma-cross@1',
          params: {
            fast: Number(request.body?.fast ?? 5),
            slow: Number(request.body?.slow ?? 20),
            initialCapital: 10_000,
          },
          bars: Number(request.body?.bars ?? 120),
        };
        const first = runBacktest(input);
        const replay = runBacktest(input);
        return {
          first,
          replay,
          reproducible: first.resultHash === replay.resultHash,
          live_trading: 'refused by design',
        };
      } catch (err) {
        if (err instanceof BacktestRefused) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', `${err.code}: ${err.message}`));
        }
        return fail(reply, err);
      }
    },
  );

  app.post('/api/v1/domains/commerce/read', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const adapter = new CommerceAdapter();
      const results = [];
      for (const capability of COMMERCE_READ_CAPABILITIES) {
        results.push(await adapter.invoke({ capability, parameters: {} }));
      }
      return { results };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/domains/commerce/write', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const adapter = new CommerceAdapter();
      // Deliberately without authorisation or a lease: the default posture must refuse.
      return await adapter.invoke({
        capability: COMMERCE_WRITE_CAPABILITY,
        parameters: { order_id: 'demo-order' },
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/v1/domains/media/render', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'operator');
      const root = join(process.cwd(), '.data', 'media-demo');
      const adapter = new MediaWorkspaceAdapter(root);
      const outcome = await adapter.invoke({
        capability: 'media.render.run.v1',
        parameters: { output: `render-${Date.now()}.json`, width: 640, height: 360 },
      });
      // The demo cleans up after itself; the manifest is returned as data, not left on disk.
      await adapter.releaseAll();
      return { outcome, workspace: '.data/media-demo' };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Continuity (§35.13): region export/import, replay proof, pending reconciliation
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    '/api/v1/continuity/regions/:id/export',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const bundle = await exportRegion(db, {
          tenantId: identity.tenantId,
          regionId: request.params.id,
          nowMs: Date.now(),
        });
        return { bundle };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Body: { bundle?: RegionBundle; renameOnConflict?: boolean } }>(
    '/api/v1/continuity/regions/import',
    async (request, reply) => {
      try {
        const identity = requireIdentity(await identityOf(request));
        requireRole(identity, 'owner');
        const bundle = request.body?.bundle;
        if (bundle === undefined) {
          return fail(reply, new ProtocolError('VALIDATION_FAILED', 'a bundle is required'));
        }

        const result = await db.transaction(async (tx) =>
          importRegion(tx, {
            tenantId: identity.tenantId,
            bundle,
            ...(request.body?.renameOnConflict === true ? { renameOnConflict: true } : {}),
          }),
        );
        return reply.code(201).send({ result });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post('/api/v1/continuity/replay-check', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      requireRole(identity, 'owner');
      return await replayProjectionAndAssertReadOnly(db, {
        tenantId: identity.tenantId,
        viewerPrincipalId: identity.userId,
        passes: 2,
      });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/v1/continuity/pending', async (request, reply) => {
    try {
      const identity = requireIdentity(await identityOf(request));
      return { tasks: await pendingReconciliation(db, identity.tenantId) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Catalogue, archive and data API groups (§29.2)
  // -------------------------------------------------------------------------
  registerReadApi({ app, db, pool, blobStore, identityOf, fail });

  // -------------------------------------------------------------------------
  // WebSocket: snapshot + sequence (§24.2)
  // -------------------------------------------------------------------------
  app.register(async (instance) => {
    instance.get('/ws', { websocket: true }, (socket, request) => {
      void (async () => {
        const identity = await resolveSession(db, request.cookies[SESSION_COOKIE]);
        if (identity === null) {
          socket.close(4401, 'authentication required');
          return;
        }

        let lastSequence = -1;
        let closed = false;
        socket.on('close', () => {
          closed = true;
        });

        const push = async (): Promise<void> => {
          if (closed) return;
          try {
            const view = await buildWorldView(db, {
              tenantId: identity.tenantId,
              viewerPrincipalId: identity.userId,
              maxSensitivity: identity.role === 'owner' ? 'sensitive' : 'internal',
              viewerRole: identity.role,
            });
            // Only push when something changed: a quiet world should not spin the CPU or the wire.
            if (view.as_of_sequence === lastSequence) return;
            lastSequence = view.as_of_sequence;
            socket.send(JSON.stringify({ type: 'projection', view }));
          } catch {
            socket.send(JSON.stringify({ type: 'error', message: 'projection unavailable' }));
          }
        };

        await push();
        // Poll the event sequence rather than subscribing to a bus. This is a real snapshot+sequence
        // protocol; replacing the timer with a bus subscription is a wiring change, not a contract
        // change, and the client already handles `as_of_sequence` (§24.2).
        const timer = setInterval(() => void push(), 2000);
        socket.on('close', () => clearInterval(timer));
      })();
    });
  });

  // -------------------------------------------------------------------------
  // Static frontend (production build), if present
  // -------------------------------------------------------------------------
  // The 3D console is the product front end. The earlier 2D console stays checked in under
  // `apps/web` as a legacy reference and is served only when the console has not been built.
  let webRoot: string | null = null;
  for (const candidate of ['apps/console/dist', 'apps/web/dist']) {
    const root = join(process.cwd(), candidate);
    try {
      await readFile(join(root, 'index.html'));
      webRoot = root;
      break;
    } catch {
      // Not built in this checkout; try the next candidate.
    }
  }

  // With no build present (development) the API still works and the UI is served by Vite.
  if (webRoot !== null) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/' });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply
          .code(404)
          .send({ error: { code: 'VALIDATION_FAILED', message: 'no such route' } });
      }
      // SPA fallback: the client router owns the paths.
      return reply.sendFile('index.html');
    });
  }

  return app;
}

/**
 * Message classification (a small duplicate of the agents package's classifier).
 *
 * Duplicated deliberately: the server must not import the agents package's internals for a lexical
 * helper, and the classifier is trivial. When it grows a second real behaviour it moves to the
 * agents package and this copy is deleted.
 */
function classifyMessage(body: string, explicit?: string): string {
  if (
    explicit !== undefined &&
    ['query', 'suggestion', 'change_request', 'control', 'new_task'].includes(explicit)
  ) {
    return explicit;
  }
  const text = body.toLowerCase();
  if (/\b(pause|stop|cancel|revoke|halt|resume)\b/.test(text) || /暂停|取消|停止|撤销/.test(body)) {
    return 'control';
  }
  if (
    /^(why|what|how|when|where|which|status|show|list)\b/.test(text) ||
    /为什么|是什么|状态|进度/.test(body)
  ) {
    return 'query';
  }
  if (/\b(change|instead|update the|modify|adjust)\b/.test(text) || /改成|改为|调整/.test(body)) {
    return 'change_request';
  }
  if (/\b(new task|another task|separately)\b/.test(text) || /新任务|另外做/.test(body)) {
    return 'new_task';
  }
  return 'suggestion';
}

/**
 * Map a protocol error code to an HTTP status.
 *
 * Kept as a table so a new code cannot silently become a 500: an unmapped code is visible in one
 * place, and the mapping follows §42's retry semantics (429 for "queue", 409 for conflicts).
 */
function httpStatusFor(code: string): number {
  switch (code) {
    case 'AUTHENTICATION_FAILED':
      return 401;
    case 'PERMISSION_DENIED':
      return 403;
    case 'VALIDATION_FAILED':
    case 'CONTRACT_MISMATCH':
    case 'VERSION_INCOMPATIBLE':
      return 400;
    case 'PRESENCE_SESSION_EXPIRED':
    case 'SECRET_GRANT_EXPIRED':
    case 'NODE_REVOKED':
      return 403;
    case 'TOOL_LEASE_CONFLICT':
    case 'IDEMPOTENCY_CONFLICT':
    case 'VERSION_CONFLICT':
    case 'APPROVAL_STALE':
    case 'APPROVAL_MISSING':
      return 409;
    case 'APPROVAL_REQUIRED':
      return 428; // precondition required: the caller must obtain approval first
    case 'BUDGET_EXCEEDED':
      return 402;
    case 'REGION_CAPACITY_FULL':
    case 'MODEL_RATE_LIMITED':
      return 429;
    case 'REGION_NOT_ACTIVE':
    case 'NODE_OFFLINE':
    case 'PROVIDER_UNHEALTHY':
      return 503;
    case 'STALE_OBSERVATION':
      return 422;
    case 'RESULT_UNKNOWN':
    case 'EXECUTION_TIMEOUT':
    case 'PROVIDER_TIMEOUT':
      return 504;
    default:
      return 500;
  }
}

/** Ensure a tenant and owner user exist (first-run bootstrap). */
export async function ensureBootstrap(
  db: Db,
  input: {
    readonly tenantSlug: string;
    readonly username: string;
    readonly password: string;
    readonly displayName?: string;
  },
): Promise<{ readonly tenantId: string; readonly userId: string }> {
  const tenants = await db
    .select()
    .from(tables.tenants)
    .where(eq(tables.tenants.slug, input.tenantSlug))
    .limit(1);

  let tenantId = tenants[0]?.id;
  if (tenantId === undefined) {
    tenantId = newId();
    await db.insert(tables.tenants).values({
      id: tenantId,
      slug: input.tenantSlug,
      displayName: input.tenantSlug,
      status: 'active',
    });
  }

  const users = await db
    .select()
    .from(tables.users)
    .where(and(eq(tables.users.tenantId, tenantId), eq(tables.users.username, input.username)))
    .limit(1);

  let userId = users[0]?.id;
  if (userId === undefined) {
    userId = newId();
    await db.insert(tables.users).values({
      id: userId,
      tenantId,
      username: input.username,
      passwordHash: await hashPassword(input.password),
      displayName: input.displayName ?? input.username,
      role: 'owner',
      secondFactorEnabled: false,
      status: 'active',
    });
  }

  await seedBuiltinCapabilities(db, tenantId);
  return { tenantId, userId };
}

/** Production main: config → pool → server → listen. */
export async function main(): Promise<void> {
  const config = loadConfig();
  // A redacted startup summary, never the secrets (§32.2).
  process.stdout.write(`config: ${JSON.stringify(describeConfig(config))}\n`);

  const pool = new Pool({
    host: config.database.host,
    port: config.database.port,
    database: config.database.database,
    user: config.database.user,
    password: config.database.password,
    max: config.database.poolMax,
  });
  const db = createDb(pool);

  const app = await buildServer({ config, pool, db });
  await app.listen({ host: '127.0.0.1', port: config.server.port });

  /**
   * Single-process deployment keeps background coordination inline. Set `WH_WORKER_INLINE=false`
   * when a standalone `apps/worker` process is running; otherwise the outbox would be drained by
   * two publishers (at-least-once delivery stays correct, but duplicate log lines are noise).
   */
  const worker = config.worker.inline
    ? startWorkerLoop({
        db,
        pool,
        sink: jsonLineSink((line) => process.stdout.write(`${line}\n`)),
        intervalMs: config.worker.intervalMs,
        artifactDir: config.artifacts.localDir,
        defaultTaskBudgetMinor: config.models.defaultTaskBudgetMinor,
        onError: (err) => {
          process.stderr.write(
            `worker tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        },
      })
    : null;

  /**
   * The agent runtime (§8.3) is what makes the agents act: it answers inbox messages and runs
   * dispatched tasks with the model. With it off the world still works — regions, tasks,
   * approvals — only no agent takes a step on its own.
   */
  const agentRuntime = config.agents.enabled
    ? startAgentRuntimeForServer({
        config,
        pool,
        db,
        modelRuntime: app.modelRuntime,
        log: (line) => process.stdout.write(`${line}\n`),
      })
    : null;
  if (agentRuntime !== null) {
    // Reported, never fatal. A provider may be connected through the console at any time, and a
    // deployment without one still serves everything else; its agents answer with a failure
    // notice until then. Demanding one at startup took a working deployment down once.
    const connected = await countConnectedModelProviders(db);
    process.stdout.write(
      `agent runtime: started, ${connected} model provider(s) connected${
        connected === 0 ? '; agents will answer with a failure notice until one is' : ''
      }\n`,
    );
  }

  const shutdown = async (): Promise<void> => {
    worker?.stop();
    // Turns in flight are cancelled and waited for. A task they were running is parked, not
    // failed: stopping the process is not a verdict on the work.
    await agentRuntime?.stop();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

/**
 * Entry point guard.
 *
 * The module is imported by tests (which call `buildServer` directly), so the server only starts
 * when this file is the process entry. Without this guard a test import would bind a port; without
 * the call, `node main.js` would exit immediately having done nothing — which is exactly the bug
 * this line fixes.
 */
const isEntryPoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('apps/server/dist/main.js') ||
    process.argv[1].endsWith('apps/server/src/main.ts') ||
    process.argv[1].endsWith('main.js'));

if (isEntryPoint) {
  main().catch((err: unknown) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
