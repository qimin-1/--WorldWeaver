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

export interface ChatModelRuntime {
  completeChat(input: {
    tenantId: string;
    agentInstanceId: string;
    taskId: string | null;
    prompt: string;
    sensitivity: Sensitivity;
    traceId: string;
  }): Promise<{ content: string; providerSlug: string; model: string }>;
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
                      maxContextTokens: 128_000,
                      maxOutputTokens: 4096,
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

  private async gatewayFor(
    tenantId: string,
    providerSlug: string,
    model: string,
    maxSensitivity: Sensitivity,
  ): Promise<ModelGateway> {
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
    if (row.credentialRef?.startsWith('secret:environment/') && this.gateway !== null) {
      return this.gateway;
    }

    const credential = await resolveModelCredential(
      this.db,
      this.vault,
      tenantId,
      row,
      this.providerConfig,
    );
    const capabilities = (row.capabilities ?? {}) as Record<string, unknown>;
    const maxContextTokens =
      typeof capabilities['maxContextTokens'] === 'number'
        ? capabilities['maxContextTokens']
        : 128_000;
    const maxOutputTokens =
      typeof capabilities['maxOutputTokens'] === 'number' ? capabilities['maxOutputTokens'] : 4096;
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
        pricePer1kInput: null,
        pricePer1kOutput: null,
        supportsJsonMode: true,
      },
    });
    return new ModelGateway({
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
  }

  async completeChat(input: {
    tenantId: string;
    agentInstanceId: string;
    taskId: string | null;
    prompt: string;
    sensitivity: Sensitivity;
    traceId: string;
  }): Promise<{ content: string; providerSlug: string; model: string }> {
    await this.ensureCatalogue(input.tenantId);
    const active = await activeModelProfile(this.db, input.tenantId, input.agentInstanceId);
    const profile = await readModelProfile(this.db, input.tenantId, active.profileSlug);
    const selected = profileModel(profile);
    const gateway = await this.gatewayFor(
      input.tenantId,
      selected.providerSlug,
      selected.model,
      profile.maxSensitivity as Sensitivity,
    );

    const requestId = newId();
    let result: GatewayResult | undefined;
    let failure: unknown;
    try {
      result = await gateway.call({
        request: {
          model: selected.model,
          requestId,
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
        model: result.resolvedModel ?? selected.model,
      };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await this.db.transaction(async (tx) => {
        const [provider] = await tx
          .select({ id: tables.modelProviders.id })
          .from(tables.modelProviders)
          .where(
            and(
              eq(tables.modelProviders.tenantId, input.tenantId),
              eq(tables.modelProviders.slug, selected.providerSlug),
            ),
          )
          .limit(1);
        if (provider === undefined) return;
        await recordUsage(tx, {
          tenantId: input.tenantId,
          providerId: provider.id,
          model: selected.model,
          agentInstanceId: input.agentInstanceId,
          taskId: input.taskId,
          attemptId: null,
          contextRef: null,
          inputTokens: result?.usage.inputTokens ?? 0,
          outputTokens: result?.usage.outputTokens ?? 0,
          costMinor: result?.costMinor ?? null,
          sensitivity: input.sensitivity,
          traceId: input.traceId,
          status: result === undefined ? 'failed' : 'succeeded',
          errorCode: failure instanceof ProtocolError ? failure.code : null,
        });
      });
    }
  }
}
