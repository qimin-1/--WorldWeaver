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
  /** The window the prompt budget is derived from; null when the provider states none. */
  readonly max_context_tokens: number | null;
  readonly max_output_tokens: number | null;
  /** Minor units per 1,000 tokens; null when the operator has not stated a price. */
  readonly price_per_1k_input: number | null;
  readonly price_per_1k_output: number | null;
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
  /** The model the default profile routes to. Always part of `models`. */
  readonly model: string;
  /**
   * Every model this provider serves.
   *
   * A relay fronts several models and the account can reach all of them, so recording only the one
   * the operator happened to type hides the rest: the console cannot offer them and the router
   * refuses them as "unknown model". Defaults to just `model` when not given.
   */
  readonly models?: readonly string[];
  readonly apiKey: string;
  readonly maxSensitivity: Sensitivity;
  /**
   * The model's real window, as the provider declares it. Stored and used to size the prompt, so a
   * large-window model is not throttled to a small one's budget.
   */
  readonly maxContextTokens?: number;
  readonly maxOutputTokens?: number;
  /**
   * Price in minor units per 1,000 tokens. Both or neither: a half-priced provider would bill
   * input and forget output, which is worse than an honestly unknown price.
   */
  readonly pricePer1kInput?: number | null;
  readonly pricePer1kOutput?: number | null;
}

/**
 * What a connected provider is assumed to offer when the operator states nothing.
 *
 * These are defaults for a *new* connection, not claims about any vendor: the console form shows
 * them and the operator can change them. They are deliberately large because the models this
 * deployment uses have large windows, and an under-stated window is the failure that actually
 * hurts — a prompt the model could have taken is refused locally.
 */
export const DEFAULT_MAX_CONTEXT_TOKENS = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 110_000;

function modelsOf(capabilities: unknown): readonly string[] {
  if (typeof capabilities !== 'object' || capabilities === null) return [];
  const models = (capabilities as { models?: unknown }).models;
  return Array.isArray(models)
    ? models.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

/**
 * The model list to store: everything the operator listed, with the routed model always present.
 *
 * Deduplicated and trimmed, in the order given, so the console shows what was entered rather than
 * a re-sorted list that no longer matches the provider's own catalogue order.
 */
function normaliseModels(models: readonly string[] | undefined, routed: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of [...(models ?? []), routed]) {
    const name = candidate.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function providerView(row: typeof tables.modelProviders.$inferSelect): ModelProviderAdminView {
  const capabilities = (row.capabilities ?? {}) as Record<string, unknown>;
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.displayName,
    base_url: row.baseUrl,
    models: modelsOf(row.capabilities),
    health: row.health,
    enabled: row.enabled,
    max_context_tokens: priceOf(capabilities['maxContextTokens']),
    max_output_tokens: priceOf(capabilities['maxOutputTokens']),
    price_per_1k_input: priceOf(capabilities['pricePer1kInput']),
    price_per_1k_output: priceOf(capabilities['pricePer1kOutput']),
  };
}

/** A stored price is a finite number of minor units, or it does not exist. */
function priceOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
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

function validate(input: ConnectModelProviderInput): { baseUrl: string; prices: Pricing } {
  const problems: string[] = [];
  if (!SLUG.test(input.slug)) problems.push('slug must be lower-kebab-case (3-48 chars)');
  if (input.displayName.trim().length < 1 || input.displayName.trim().length > 80) {
    problems.push('displayName must be 1-80 characters');
  }
  if (!MODEL.test(input.model)) problems.push('model contains unsupported characters');
  for (const name of input.models ?? []) {
    if (!MODEL.test(name.trim())) problems.push(`model ${JSON.stringify(name)} is invalid`);
  }
  for (const [field, value] of [
    ['maxContextTokens', input.maxContextTokens],
    ['maxOutputTokens', input.maxOutputTokens],
  ] as const) {
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > 10_000_000) {
      problems.push(`${field} must be an integer between 1 and 10000000`);
    }
  }
  if (
    input.maxContextTokens !== undefined &&
    input.maxOutputTokens !== undefined &&
    input.maxOutputTokens >= input.maxContextTokens
  ) {
    // A model cannot promise to emit as much as it can read; the prompt would be squeezed to
    // nothing and every turn would fail the budget check.
    problems.push('maxOutputTokens must be smaller than maxContextTokens');
  }
  if (input.apiKey.trim().length < 1) problems.push('apiKey is required');
  if (!(input.maxSensitivity in SENSITIVITY_RANK)) {
    problems.push('maxSensitivity is invalid');
  }
  const prices = validatePricing(input.pricePer1kInput, input.pricePer1kOutput, problems);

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
  return { baseUrl, prices };
}

/** A price pair, or nothing at all. Both sides of a token price travel together. */
interface Pricing {
  readonly pricePer1kInput: number | null;
  readonly pricePer1kOutput: number | null;
}

function validatePricing(
  input: number | null | undefined,
  output: number | null | undefined,
  problems: string[],
): Pricing {
  const normalised = (value: number | null | undefined): number | null =>
    value === undefined || value === null ? null : value;
  const inputPrice = normalised(input);
  const outputPrice = normalised(output);

  if ((inputPrice === null) !== (outputPrice === null)) {
    problems.push('pricePer1kInput and pricePer1kOutput must be given together');
  }
  for (const [name, value] of [
    ['pricePer1kInput', inputPrice],
    ['pricePer1kOutput', outputPrice],
  ] as const) {
    if (value === null) continue;
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
      problems.push(`${name} must be between 0 and 1000000 minor units per 1000 tokens`);
    }
  }
  return { pricePer1kInput: inputPrice, pricePer1kOutput: outputPrice };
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
  const { baseUrl, prices } = validate(input);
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

    const models = normaliseModels(input.models, input.model);
    const capabilities = {
      streaming: true,
      toolCalls: true,
      structuredOutput: true,
      vision: false,
      maxContextTokens: input.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS,
      maxOutputTokens: input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      models,
      // Stored with the provider so the runtime route, the probe and a restart all price alike.
      ...(prices.pricePer1kInput === null
        ? {}
        : {
            pricePer1kInput: prices.pricePer1kInput,
            pricePer1kOutput: prices.pricePer1kOutput,
          }),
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
  const stored = (row.capabilities ?? {}) as Record<string, unknown>;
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
        // The stored window, so the probe describes the same model the runtime will call.
        maxContextTokens: priceOf(stored['maxContextTokens']),
        maxOutputTokens: priceOf(stored['maxOutputTokens']),
      },
      pricePer1kInput: priceOf(stored['pricePer1kInput']),
      pricePer1kOutput: priceOf(stored['pricePer1kOutput']),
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

/**
 * Point a profile at another model the same provider serves.
 *
 * A relay fronts several models and the operator records all of them, but a profile has exactly one
 * primary route. Without this the other models are listed and unusable: there was no way to move the
 * route from the model that happened to be typed at connect time to any of its siblings.
 *
 * The model must be one the provider declared: a typo would otherwise become a provider error at
 * the first call instead of a refusal here.
 */
export async function switchProfileModel(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly profileSlug: string;
    readonly providerSlug: string;
    readonly model: string;
    readonly now?: Date;
  },
): Promise<ModelProfileSummary> {
  const [provider] = await tx
    .select()
    .from(tables.modelProviders)
    .where(
      and(
        eq(tables.modelProviders.tenantId, input.tenantId),
        eq(tables.modelProviders.slug, input.providerSlug),
      ),
    )
    .limit(1);
  if (provider === undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model provider ${input.providerSlug} is not connected`,
    );
  }
  if (!provider.enabled) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model provider ${input.providerSlug} is disabled`,
    );
  }
  const declared = modelsOf(provider.capabilities);
  if (!declared.includes(input.model)) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `${input.model} is not one of the models ${input.providerSlug} serves (${declared.join(', ') || 'none recorded'})`,
    );
  }

  const [profile] = await tx
    .select()
    .from(tables.modelProfiles)
    .where(
      and(
        eq(tables.modelProfiles.tenantId, input.tenantId),
        eq(tables.modelProfiles.slug, input.profileSlug),
      ),
    )
    .for('update');
  if (profile === undefined) {
    throw new ProtocolError(
      'VALIDATION_FAILED',
      `model profile ${input.profileSlug} does not exist`,
    );
  }

  const [saved] = await tx
    .update(tables.modelProfiles)
    .set({
      config: {
        ...(profile.config as Record<string, unknown>),
        primary: { provider_slug: input.providerSlug, model: input.model },
      },
      updatedAt: input.now ?? new Date(),
    })
    .where(eq(tables.modelProfiles.id, profile.id))
    .returning();
  if (saved === undefined) throw new Error('model profile update returned no row');
  return profileView(saved);
}
