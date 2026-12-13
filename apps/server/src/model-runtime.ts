/**
 * Production model-runtime wiring (WH-SPEC-001 §9, §8.5).
 *
 * Configuration constructs the provider once; each chat resolves the agent's
 * current persisted profile before calling the gateway. Provider credentials
 * stay in process memory and only their environment reference reaches the DB.
 */

import { and, eq } from 'drizzle-orm';

import { activeModelProfile, readModelProfile, profileModel } from '@world-harness/agents';
import { tables, type Db } from '@world-harness/events';
import type { ModelProviderConfig } from '@world-harness/kernel';
import {
  ModelGateway,
  OpenAiCompatProvider,
  recordUsage,
  type GatewayResult,
} from '@world-harness/models';
import { newId, ProtocolError, type Sensitivity } from '@world-harness/protocol';
import type { SecretProvider } from '@world-harness/vault';

import { resolveModelCredential } from './model-credentials.js';

/** The engine an agent's active profile routes to right now, and the provider row it bills to. */
export interface ResolvedModel {
  readonly gateway: ModelGateway;
  readonly model: string;
  readonly providerSlug: string;
  readonly providerId: string;
  /** Highest sensitivity this route may carry (§9.2). */
  readonly maxSensitivity: Sensitivity;
  /** The model's window as the provider declared it; `null` when unknown. */
  readonly maxContextTokens: number | null;
  readonly maxOutputTokens: number | null;
}

/** One row of the model usage ledger (§9.4). */
export interface ModelUsageRecord {
  readonly tenantId: string;
  readonly providerId: string;
  readonly model: string;
  readonly agentInstanceId: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMinor: number | null;
  readonly sensitivity: Sensitivity;
  readonly traceId: string;
  readonly status: 'succeeded' | 'failed';
  readonly errorCode: string | null;
}

export interface ChatModelRuntime {
  completeChat(input: {
    tenantId: string;
    agentInstanceId: string;
    taskId: string | null;
    prompt: string;
    sensitivity: Sensitivity;
    traceId: string;
  }): Promise<{ content: string; providerSlug: string; model: string }>;
  /** Resolve the engine the agent's active profile routes to. The agent runtime requires it. */
  resolveModel?(input: { tenantId: string; agentInstanceId: string }): Promise<ResolvedModel>;
  /** Write one usage-ledger row for a model call made through a resolved route. */
  recordModelUsage?(record: ModelUsageRecord): Promise<void>;
}

export class ConfiguredModelRuntime implements ChatModelRuntime {
  private readonly gateway: ModelGateway | null;
  private readonly providerConfig: ModelProviderConfig | null;
  private readonly vault: SecretProvider | null;
  private readonly allowExternalSensitiveData: boolean;

  constructor(
    private readonly db: Db,
    providerConfig: ModelProviderConfig | null,
    allowExternalSensitiveData: boolean,
    gateway?: ModelGateway,
    vault?: SecretProvider,
  ) {
    this.providerConfig = providerConfig;
    this.allowExternalSensitiveData = allowExternalSensitiveData;
    this.vault = vault ?? null;
    this.gateway =
      gateway ??
      (providerConfig === null
        ? null
        : new ModelGateway({
            routes: [
              {
                provider: new OpenAiCompatProvider({
                  slug: providerConfig.slug,
                  baseUrl: providerConfig.baseUrl,
                  apiKey: providerConfig.apiKey,
                  profile: {
                    models: [providerConfig.model],
                    capabilities: {
                      streaming: true,
                      toolCalls: true,
                      structuredOutput: true,
                      vision: false,
                      // Not invented: this path takes its model from environment settings that do
                      // not state a window, and a made-up 128k/4096 was exactly what capped a
                      // larger model. `null` means "unknown", and the prompt budget then keeps its
                      // own documented default instead of a number nobody declared.
                      maxContextTokens: null,
                      maxOutputTokens: null,
                    },
                    pricePer1kInput: null,
                    pricePer1kOutput: null,
                    supportsJsonMode: true,
                  },
                }),
                providerSlug: providerConfig.slug,
                model: providerConfig.model,
                maxSensitivity: providerConfig.maxSensitivity,
                external: providerConfig.external,
                costRank: providerConfig.costRank,
                enabled: true,
              },
            ],
            allowExternalSensitiveData,
          }));
  }

  async ensureCatalogue(tenantId: string): Promise<void> {
    const config = this.providerConfig;
    if (config === null) return;
    await this.db.transaction(async (tx) => {
      await tx
        .insert(tables.modelProviders)
        .values({
          id: newId(),
          tenantId,
          slug: config.slug,
          kind: 'openai-compatible',
          displayName: config.slug,
          credentialRef: `secret:environment/${config.slug}`,
          baseUrl: config.baseUrl,
          capabilities: {
            streaming: true,
            toolCalls: true,
            structuredOutput: true,
            models: [config.model],
          },
          enabled: true,
        })
        .onConflictDoUpdate({
          target: [tables.modelProviders.tenantId, tables.modelProviders.slug],
          set: {
            baseUrl: config.baseUrl,
            capabilities: {
              streaming: true,
              toolCalls: true,
              structuredOutput: true,
              models: [config.model],
            },
            enabled: true,
            updatedAt: new Date(),
          },
        });

      await tx
        .insert(tables.modelProfiles)
        .values({
          id: newId(),
          tenantId,
          slug: 'default',
          displayName: 'Default model route',
          maxSensitivity: config.maxSensitivity,
          config: {
            primary: {
              provider_slug: config.slug,
              model: config.model,
            },
          },
        })
        .onConflictDoNothing({
          target: [tables.modelProfiles.tenantId, tables.modelProfiles.slug],
        });
    });
  }

  private async routeFor(
    tenantId: string,
    providerSlug: string,
    model: string,
    maxSensitivity: Sensitivity,
  ): Promise<{
    gateway: ModelGateway;
    providerId: string;
    maxContextTokens: number | null;
    maxOutputTokens: number | null;
  }> {
    const [row] = await this.db
      .select()
      .from(tables.modelProviders)
      .where(
        and(
          eq(tables.modelProviders.tenantId, tenantId),
          eq(tables.modelProviders.slug, providerSlug),
        ),
      )
      .limit(1);
    if (row === undefined) {
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        `no model provider named ${providerSlug} is connected`,
      );
    }
    if (!row.enabled) {
      throw new ProtocolError('PROVIDER_UNHEALTHY', `model provider ${providerSlug} is disabled`);
    }
    // Read before the environment branch: the window is a property of the row, and both branches
    // need it, so the route can size the prompt instead of guessing.
    const declared = (row.capabilities ?? {}) as Record<string, unknown>;
    const windowOf = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
    const rowContextTokens = windowOf(declared['maxContextTokens']);
    const rowOutputTokens = windowOf(declared['maxOutputTokens']);

    if (row.credentialRef?.startsWith('secret:environment/') && this.gateway !== null) {
      return {
        gateway: this.gateway,
        providerId: row.id,
        maxContextTokens: rowContextTokens,
        maxOutputTokens: rowOutputTokens,
      };
    }

    const credential = await resolveModelCredential(
      this.db,
      this.vault,
      tenantId,
      row,
      this.providerConfig,
    );
    // The provider's own numbers. The old fallbacks (128k / 4096) were invented here, not read
    // from anywhere, and they silently capped a model that declares a far larger window; an
    // undeclared window is now `null` and the caller keeps its own default instead.
    const maxContextTokens = rowContextTokens;
    const maxOutputTokens = rowOutputTokens;
    const capabilities = declared;
    // A price the operator stated is the only source of a real cost: without it the gateway
    // reports `null`, the ledger marks the row `unknown`, and the task budget cannot gate.
    const priceOf = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    const pricePer1kInput = priceOf(capabilities['pricePer1kInput']);
    const pricePer1kOutput = priceOf(capabilities['pricePer1kOutput']);
    const provider = new OpenAiCompatProvider({
      slug: row.slug,
      baseUrl: credential.baseUrl,
      apiKey: credential.apiKey,
      profile: {
        models: [model],
        capabilities: {
          streaming: true,
          toolCalls: true,
          structuredOutput: true,
          vision: false,
          maxContextTokens,
          maxOutputTokens,
        },
        pricePer1kInput,
        pricePer1kOutput,
        supportsJsonMode: true,
      },
    });
    const gateway = new ModelGateway({
      routes: [
        {
          provider,
          providerSlug: row.slug,
          model,
          maxSensitivity,
          external: true,
          costRank: 1,
          enabled: true,
        },
      ],
      allowExternalSensitiveData: this.allowExternalSensitiveData,
    });
    return {
      gateway,
      providerId: row.id,
      maxContextTokens,
      maxOutputTokens,
    };
  }

  async resolveModel(input: { tenantId: string; agentInstanceId: string }): Promise<ResolvedModel> {
    await this.ensureCatalogue(input.tenantId);
    const active = await activeModelProfile(this.db, input.tenantId, input.agentInstanceId);
    const profile = await readModelProfile(this.db, input.tenantId, active.profileSlug);
    const selected = profileModel(profile);
    const maxSensitivity = profile.maxSensitivity as Sensitivity;
    const route = await this.routeFor(
      input.tenantId,
      selected.providerSlug,
      selected.model,
      maxSensitivity,
    );
    return {
      gateway: route.gateway,
      model: selected.model,
      providerSlug: selected.providerSlug,
      providerId: route.providerId,
      maxSensitivity,
      maxContextTokens: route.maxContextTokens,
      maxOutputTokens: route.maxOutputTokens,
    };
  }

  async recordModelUsage(record: ModelUsageRecord): Promise<void> {
    await this.db.transaction(async (tx) => {
      await recordUsage(tx, {
        tenantId: record.tenantId,
        providerId: record.providerId,
        model: record.model,
        agentInstanceId: record.agentInstanceId,
        taskId: record.taskId,
        attemptId: record.attemptId,
        contextRef: null,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        costMinor: record.costMinor,
        sensitivity: record.sensitivity,
        traceId: record.traceId,
        status: record.status,
        errorCode: record.errorCode,
      });
    });
  }

  async completeChat(input: {
    tenantId: string;
    agentInstanceId: string;
    taskId: string | null;
    prompt: string;
    sensitivity: Sensitivity;
    traceId: string;
  }): Promise<{ content: string; providerSlug: string; model: string }> {
    const route = await this.resolveModel(input);

    let result: GatewayResult | undefined;
    let failure: unknown;
    try {
      result = await route.gateway.call({
        request: {
          model: route.model,
          requestId: newId(),
          sensitivity: input.sensitivity,
          messages: [
            {
              role: 'system',
              content:
                'Answer as the selected World Harness agent. Do not claim tool execution without a tool result.',
            },
            { role: 'user', content: input.prompt },
          ],
          maxOutputTokens: 1024,
          timeoutMs: 120_000,
        },
        budget: { remainingMinor: null, spentMinor: 0 },
      });
      return {
        content: result.content,
        providerSlug: result.providerSlug,
        model: result.resolvedModel ?? route.model,
      };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.recordModelUsage({
        tenantId: input.tenantId,
        providerId: route.providerId,
        model: route.model,
        agentInstanceId: input.agentInstanceId,
        taskId: input.taskId,
        attemptId: null,
        inputTokens: result?.usage.inputTokens ?? 0,
        outputTokens: result?.usage.outputTokens ?? 0,
        costMinor: result?.costMinor ?? null,
        sensitivity: input.sensitivity,
        traceId: input.traceId,
        status: result === undefined ? 'failed' : 'succeeded',
        errorCode: failure instanceof ProtocolError ? failure.code : null,
      });
    }
  }
}
