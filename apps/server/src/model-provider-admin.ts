/**
 * Console-side model API connection (§9, §23.1, §49.7).
 *
 * The operator supplies a base URL, a model name and an API key. The key goes straight into the
 * configured SecretProvider; the database receives only `secret:<id>` plus provider metadata. A
 * successful connection also points the tenant's `default` profile at that provider so the next
 * agent chat uses it without a restart.
 */

import { and, eq, isNull } from 'drizzle-orm';

import { tables, type Db, type Tx } from '@world-harness/events';
import { OpenAiCompatProvider } from '@world-harness/models';
import { ProtocolError, SENSITIVITY_RANK, newId, type Sensitivity } from '@world-harness/protocol';
import {
  createSecret,
  rotateSecret,
  type SecretProvider,
  type SecretMetadataView,
} from '@world-harness/vault';

import { resolveModelCredential } from './model-credentials.js';
import type { ModelProviderConfig } from '@world-harness/kernel';

const SLUG = /^[a-z][a-z0-9-]{2,47}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,120}$/;

export interface ModelProviderAdminView {
  readonly id: string;
  readonly slug: string;
  readonly display_name: string;
  readonly base_url: string | null;
  readonly models: readonly string[];
  readonly health: string;
  readonly enabled: boolean;
}

export interface ModelProfileSummary {
  readonly slug: string;
  readonly display_name: string;
  readonly max_sensitivity: Sensitivity;
  readonly primary: { readonly provider_slug: string; readonly model: string };
}

export interface ModelConnectionView {
  readonly provider: ModelProviderAdminView;
  readonly profile: ModelProfileSummary;
  readonly secret: SecretMetadataView;
}

export interface ConnectModelProviderInput {
  readonly tenantId: string;
  readonly actorId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly maxSensitivity: Sensitivity;
}

function modelsOf(capabilities: unknown): readonly string[] {
  if (typeof capabilities !== 'object' || capabilities === null) return [];
  const models = (capabilities as { models?: unknown }).models;
  return Array.isArray(models)
    ? models.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

function providerView(row: typeof tables.modelProviders.$inferSelect): ModelProviderAdminView {
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.displayName,
    base_url: row.baseUrl,
    models: modelsOf(row.capabilities),
    health: row.health,
    enabled: row.enabled,
  };
}

function profileView(row: typeof tables.modelProfiles.$inferSelect): ModelProfileSummary {
  const config = (row.config ?? {}) as { primary?: { provider_slug?: unknown; model?: unknown } };
  const primary = config.primary ?? {};
  return {
    slug: row.slug,
    display_name: row.displayName,
    max_sensitivity: row.maxSensitivity as Sensitivity,
    primary: {
      provider_slug: typeof primary.provider_slug === 'string' ? primary.provider_slug : '',
      model: typeof primary.model === 'string' ? primary.model : '',
    },
  };
}

function validate(input: ConnectModelProviderInput): { baseUrl: string } {
  const problems: string[] = [];
  if (!SLUG.test(input.slug)) problems.push('slug must be lower-kebab-case (3-48 chars)');
  if (input.displayName.trim().length < 1 || input.displayName.trim().length > 80) {
    problems.push('displayName must be 1-80 characters');
  }
  if (!MODEL.test(input.model)) problems.push('model contains unsupported characters');
  if (input.apiKey.trim().length < 1) problems.push('apiKey is required');
  if (!(input.maxSensitivity in SENSITIVITY_RANK)) {
    problems.push('maxSensitivity is invalid');
  }

  let baseUrl = '';
  try {
    const url = new URL(input.baseUrl.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      problems.push('baseUrl must be http(s)');
    }
    if (url.username.length > 0 || url.password.length > 0) {
      problems.push('baseUrl must not contain credentials');
    }
    if (url.search.length > 0 || url.hash.length > 0) {
      problems.push('baseUrl must not contain a query or fragment');
    }
    baseUrl = url.toString().replace(/\/+$/, '');
  } catch {
    problems.push('baseUrl must be an absolute URL');
  }

  if (problems.length > 0) {
    throw new ProtocolError('VALIDATION_FAILED', problems.join('; '));
  }
  return { baseUrl };
}

/**
 * Create or update a model provider. Re-connecting the same slug rotates the existing vault secret
 * instead of leaving old material behind.
 */
export async function connectModelProvider(
  tx: Tx,
  vault: SecretProvider,
  input: ConnectModelProviderInput,
): Promise<ModelConnectionView> {
  const { baseUrl } = validate(input);
  const now = new Date();
  const [existing] = await tx
    .select()
    .from(tables.modelProviders)
    .where(
      and(
        eq(tables.modelProviders.tenantId, input.tenantId),
        eq(tables.modelProviders.slug, input.slug),
      ),
    )
    .for('update');

  let secret: SecretMetadataView;
  let createdReference: string | null = null;
  const previousRef = existing?.credentialRef ?? '';
  const previousSecretId =
    previousRef.startsWith('secret:') && !previousRef.startsWith('secret:environment/')
      ? previousRef.slice('secret:'.length)
      : null;

  try {
    if (previousSecretId !== null) {
      const [active] = await tx
        .select({ id: tables.secretsMetadata.id })
        .from(tables.secretsMetadata)
        .where(
          and(
            eq(tables.secretsMetadata.id, previousSecretId),
            eq(tables.secretsMetadata.tenantId, input.tenantId),
            isNull(tables.secretsMetadata.revokedAt),
          ),
        )
        .limit(1);
      if (active !== undefined) {
        secret = await rotateSecret(
          tx,
          { provider: vault },
          {
            tenantId: input.tenantId,
            secretId: active.id,
            material: input.apiKey,
            actorId: input.actorId,
            nowMs: Date.now(),
          },
        );
      } else {
        secret = await createSecret(
          tx,
          { provider: vault },
          {
            tenantId: input.tenantId,
            name: `model:${input.slug}`,
            material: input.apiKey,
            scopes: ['model:call'],
            actorId: input.actorId,
            nowMs: Date.now(),
          },
        );
        createdReference = secret.secret_id;
      }
    } else {
      secret = await createSecret(
        tx,
        { provider: vault },
        {
          tenantId: input.tenantId,
          name: `model:${input.slug}`,
          material: input.apiKey,
          scopes: ['model:call'],
          actorId: input.actorId,
          nowMs: Date.now(),
        },
      );
      createdReference = secret.secret_id;
    }

    const capabilities = {
      streaming: true,
      toolCalls: true,
      structuredOutput: true,
      vision: false,
      maxContextTokens: 128_000,
      maxOutputTokens: 4096,
      models: [input.model],
    };
    const [provider] = await tx
      .insert(tables.modelProviders)
      .values({
        id: existing?.id ?? newId(),
        tenantId: input.tenantId,
        slug: input.slug,
        kind: 'openai-compatible',
        displayName: input.displayName.trim(),
        credentialRef: `secret:${secret.secret_id}`,
        baseUrl,
        capabilities,
        health: 'unknown',
        enabled: true,
      })
      .onConflictDoUpdate({
        target: [tables.modelProviders.tenantId, tables.modelProviders.slug],
        set: {
          kind: 'openai-compatible',
          displayName: input.displayName.trim(),
          credentialRef: `secret:${secret.secret_id}`,
          baseUrl,
          capabilities,
          health: 'unknown',
          enabled: true,
          updatedAt: now,
        },
      })
      .returning();
    if (provider === undefined) throw new Error('model provider upsert returned no row');

    const primary = { provider_slug: input.slug, model: input.model };
    const savedProfile = await upsertProfile(tx, {
      tenantId: input.tenantId,
      slug: 'default',
      displayName: '默认模型路由',
      primary,
      maxSensitivity: input.maxSensitivity,
      now,
    });
    // Older seeded definitions reference this alias. Keep it as a compatibility route so a
    // console connection takes effect without rewriting immutable definition versions.
    await upsertProfile(tx, {
      tenantId: input.tenantId,
      slug: 'dev-profile',
      displayName: '兼容旧种子路由',
      primary,
      maxSensitivity: input.maxSensitivity,
      now,
    });

    return {
      provider: providerView(provider),
      profile: savedProfile,
      secret,
    };
  } catch (error) {
    // The vault write happens before the database commit. If the transaction rolls back, remove
    // the orphaned material rather than leaving an unreachable secret file behind.
    if (createdReference !== null) {
      await vault.remove(createdReference).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Create or update one profile's primary route. Used for `default` and for the legacy
 * `dev-profile` alias that older seeded agent definitions still reference.
 */
async function upsertProfile(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly slug: string;
    readonly displayName: string;
    readonly primary: { readonly provider_slug: string; readonly model: string };
    readonly maxSensitivity: Sensitivity;
    readonly now: Date;
  },
): Promise<ModelProfileSummary> {
  const [profile] = await tx
    .select()
    .from(tables.modelProfiles)
    .where(
      and(
        eq(tables.modelProfiles.tenantId, input.tenantId),
        eq(tables.modelProfiles.slug, input.slug),
      ),
    )
    .for('update');

  const [saved] =
    profile === undefined
      ? await tx
          .insert(tables.modelProfiles)
          .values({
            id: newId(),
            tenantId: input.tenantId,
            slug: input.slug,
            displayName: input.displayName,
            config: { primary: input.primary },
            maxSensitivity: input.maxSensitivity,
          })
          .returning()
      : await tx
          .update(tables.modelProfiles)
          .set({
            config: { ...(profile.config as Record<string, unknown>), primary: input.primary },
            maxSensitivity: input.maxSensitivity,
            updatedAt: input.now,
          })
          .where(eq(tables.modelProfiles.id, profile.id))
          .returning();
  if (saved === undefined) throw new Error('model profile upsert returned no row');
  return profileView(saved);
}

/** Probe the provider's `/models` endpoint. It spends no tokens and returns no credential. */
export async function probeModelProvider(
  db: Db,
  vault: SecretProvider | null,
  tenantId: string,
  slug: string,
  environment: ModelProviderConfig | null,
): Promise<{
  readonly health: { state: string; checked_at: string; detail?: string };
  readonly provider: ModelProviderAdminView;
}> {
  const [row] = await db
    .select()
    .from(tables.modelProviders)
    .where(and(eq(tables.modelProviders.tenantId, tenantId), eq(tables.modelProviders.slug, slug)))
    .limit(1);
  if (row === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'model provider does not exist');
  }
  if (!row.enabled) {
    throw new ProtocolError('VALIDATION_FAILED', 'model provider is disabled');
  }
  const credential = await resolveModelCredential(db, vault, tenantId, row, environment);
  const models = modelsOf(row.capabilities);
  const provider = new OpenAiCompatProvider({
    slug: row.slug,
    baseUrl: credential.baseUrl,
    apiKey: credential.apiKey,
    profile: {
      models: models.length > 0 ? models : ['probe'],
      capabilities: {
        streaming: true,
        toolCalls: true,
        structuredOutput: true,
        vision: false,
        maxContextTokens: 128_000,
        maxOutputTokens: 4096,
      },
      pricePer1kInput: null,
      pricePer1kOutput: null,
      supportsJsonMode: true,
    },
  });
  const health = await provider.health();
  const [updated] = await db
    .update(tables.modelProviders)
    .set({ health: health.state, updatedAt: new Date() })
    .where(and(eq(tables.modelProviders.tenantId, tenantId), eq(tables.modelProviders.slug, slug)))
    .returning();
  return {
    health: {
      state: health.state,
      checked_at: health.checkedAt,
      ...(health.detail === undefined ? {} : { detail: health.detail }),
    },
    provider: providerView(updated ?? row),
  };
}

export async function disableModelProvider(
  db: Db,
  tenantId: string,
  slug: string,
): Promise<ModelProviderAdminView> {
  const [updated] = await db
    .update(tables.modelProviders)
    .set({ enabled: false, health: 'unknown', updatedAt: new Date() })
    .where(and(eq(tables.modelProviders.tenantId, tenantId), eq(tables.modelProviders.slug, slug)))
    .returning();
  if (updated === undefined) {
    throw new ProtocolError('VALIDATION_FAILED', 'model provider does not exist');
  }
  return providerView(updated);
}
