/**
 * Model-profile switching for one agent instance (WH-SPEC-001 §3.2, §8.1, §9.2; AG-01).
 *
 * The acceptance case is "same agent switches two model profiles". The tests hold three claims:
 *
 *  1. the switch changes the engine but not the identity — same instance id, same pinned
 *     definition version, no new definition row;
 *  2. the binding is durable and derived from the event stream, so it survives a restart and is
 *     auditable (one event per actual change, none for a no-op);
 *  3. the next model call actually goes to the other provider: the profile's primary model is
 *     resolved and the gateway serves it from the provider the profile names.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { Pool } from 'pg';

import { newId } from '@world-harness/protocol';
import {
  cleanTenant,
  createDb,
  createTx,
  tables,
  withTransaction,
  type Db,
} from '@world-harness/events';
import { FakeProvider, ModelGateway } from '@world-harness/models';

import { createInstance } from './instance.js';
import {
  activeModelProfile,
  profileModel,
  readModelProfile,
  switchModelProfile,
} from './profile.js';

const TEST_URL = process.env.WH_TEST_DATABASE_URL;
const hasTestDatabase = typeof TEST_URL === 'string' && TEST_URL.length > 0;

describe.skipIf(!hasTestDatabase)('model profile switching (AG-01)', () => {
  let pool: Pool;
  let db: Db;
  let tenantId: string;
  let definitionId: string;
  let instanceId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 4 });
    db = createDb(pool);
    tenantId = `t-${newId()}`;
  });

  afterAll(async () => {
    await cleanTenant(db, tenantId);
    await pool.end();
  });

  beforeEach(async () => {
    await cleanTenant(db, tenantId);

    for (const [slug, provider, model] of [
      ['standard', 'fake-small', 'small-model'],
      ['premium', 'fake-large', 'large-model'],
    ] as const) {
      await db.insert(tables.modelProfiles).values({
        id: newId(),
        tenantId,
        slug,
        displayName: slug,
        config: { primary: { provider_slug: provider, model } },
        maxSensitivity: 'internal',
      });
    }

    definitionId = newId();
    await db.insert(tables.agentDefinitions).values({
      id: definitionId,
      tenantId,
      slug: `worker-${definitionId.slice(0, 8)}`,
      displayName: 'Worker',
      role: 'worker',
      status: 'active',
      currentVersion: 1,
    });
    await db.insert(tables.agentDefinitionVersions).values({
      agentDefinitionId: definitionId,
      versionNo: 1,
      tenantId,
      role: 'worker',
      definition: {
        display_name: 'Worker',
        model_policy: { profile_ref: 'standard' },
      },
      publishedAt: new Date(),
      publishedBy: 'test',
    });

    const instance = await withTransaction(pool, async (_tx, client) =>
      createInstance(createTx(client), async () => undefined, {
        tenantId,
        agentDefinitionId: definitionId,
        definitionVersion: 1,
      }),
    );
    instanceId = instance.id;
  });

  async function profileNow() {
    return withTransaction(pool, async (_tx, client) =>
      activeModelProfile(createTx(client), tenantId, instanceId),
    );
  }

  async function switchTo(slug: string, reason = 'capacity in the cheap provider') {
    return withTransaction(pool, async (_tx, client) =>
      switchModelProfile(createTx(client), {
        tenantId,
        instanceId,
        profileSlug: slug,
        operatorId: 'operator-1',
        reason,
        nowMs: Date.now(),
      }),
    );
  }

  it('starts on the definition profile and reports where the binding came from', async () => {
    const active = await profileNow();
    expect(active).toMatchObject({
      profileSlug: 'standard',
      source: 'definition',
      changedAt: null,
    });
  });

  it('switches engines without changing the agent identity', async () => {
    const first = await switchTo('premium');
    expect(first).toMatchObject({
      fromProfile: 'standard',
      profileSlug: 'premium',
      changed: true,
    });

    const active = await profileNow();
    expect(active).toMatchObject({ profileSlug: 'premium', source: 'switch' });

    const [instance] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(instance!.id).toBe(instanceId);
    expect(instance!.agentDefinitionId).toBe(definitionId);
    expect(instance!.definitionVersion).toBe(1);

    // One definition version still — the profile is not part of identity.
    const versions = await db
      .select({ versionNo: tables.agentDefinitionVersions.versionNo })
      .from(tables.agentDefinitionVersions)
      .where(eq(tables.agentDefinitionVersions.agentDefinitionId, definitionId));
    expect(versions).toHaveLength(1);

    const switches = await db
      .select({ data: tables.events.data })
      .from(tables.events)
      .where(
        and(
          eq(tables.events.tenantId, tenantId),
          eq(tables.events.eventType, 'agent.profile_switched'),
          eq(tables.events.agentInstanceId, instanceId),
        ),
      );
    expect(switches).toHaveLength(1);
    expect(switches[0]!.data).toMatchObject({
      from_profile: 'standard',
      to_profile: 'premium',
      definition_version: 1,
      operator_id: 'operator-1',
    });

    // And back: the latest switch wins.
    await switchTo('standard', 'premium provider recovered');
    expect((await profileNow()).profileSlug).toBe('standard');
  });

  it('writes nothing when the instance is already on that profile', async () => {
    const noop = await switchTo('standard');
    expect(noop).toMatchObject({ changed: false, profileSlug: 'standard' });

    const switches = await db
      .select({ eventId: tables.events.eventId })
      .from(tables.events)
      .where(eq(tables.events.eventType, 'agent.profile_switched'));
    expect(switches).toHaveLength(0);
  });

  it('refuses an unknown profile instead of binding to nothing', async () => {
    await expect(switchTo('does-not-exist')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const [instance] = await db
      .select()
      .from(tables.agentInstances)
      .where(eq(tables.agentInstances.id, instanceId));
    expect(instance!.status).toBe('idle');
  });

  it('refuses to switch mid-step or after termination', async () => {
    await db
      .update(tables.agentInstances)
      .set({ status: 'executing', currentStep: 'tool:server.restart' })
      .where(eq(tables.agentInstances.id, instanceId));

    await expect(switchTo('premium')).rejects.toThrow(/step is in flight/);

    await db
      .update(tables.agentInstances)
      .set({ status: 'terminated' })
      .where(eq(tables.agentInstances.id, instanceId));

    await expect(switchTo('premium')).rejects.toThrow(/terminated/);
  });

  it('requires a reason', async () => {
    await expect(switchTo('premium', '   ')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('routes the next call through the provider the new profile names', async () => {
    const small = new FakeProvider({ slug: 'fake-small', models: ['small-model'] });
    const large = new FakeProvider({ slug: 'fake-large', models: ['large-model'] });
    const gateway = new ModelGateway({
      routes: [
        {
          provider: small,
          providerSlug: 'fake-small',
          model: 'small-model',
          maxSensitivity: 'internal',
          costRank: 1,
          enabled: true,
        },
        {
          provider: large,
          providerSlug: 'fake-large',
          model: 'large-model',
          maxSensitivity: 'internal',
          costRank: 2,
          enabled: true,
        },
      ],
    });

    const standardProfile = await withTransaction(pool, async (_tx, client) =>
      readModelProfile(createTx(client), tenantId, (await profileNow()).profileSlug),
    );
    const firstCall = await gateway.call({
      request: {
        model: profileModel(standardProfile).model,
        messages: [{ role: 'user', content: 'hello' }],
        sensitivity: 'internal',
        requestId: 'req-standard',
      },
      budget: { remainingMinor: null, spentMinor: 0 },
    });
    expect(firstCall.providerSlug).toBe('fake-small');

    await switchTo('premium');

    const premiumProfile = await withTransaction(pool, async (_tx, client) =>
      readModelProfile(createTx(client), tenantId, (await profileNow()).profileSlug),
    );
    const secondCall = await gateway.call({
      request: {
        model: profileModel(premiumProfile).model,
        messages: [{ role: 'user', content: 'hello' }],
        sensitivity: 'internal',
        requestId: 'req-premium',
      },
      budget: { remainingMinor: null, spentMinor: 0 },
    });

    expect(secondCall.providerSlug).toBe('fake-large');
    expect(small.received()).toHaveLength(1);
    expect(large.received()).toHaveLength(1);
  });
});
