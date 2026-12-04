/**
 * Resolve the credential for one model provider at the execution boundary.
 *
 * The environment-provided route keeps its value in process memory. A route connected through the
 * console stores only `secret:<id>` in `model_providers`; the material stays in the vault and is
 * read here, immediately before a provider call. Nothing returns the material to HTTP or logs.
 */

import { and, eq, isNull } from 'drizzle-orm';

import type { ModelProviderConfig } from '@world-harness/kernel';
import { tables, type Db, type Tx } from '@world-harness/events';
import { ProtocolError } from '@world-harness/protocol';
import type { SecretProvider } from '@world-harness/vault';

export interface ModelCredential {
  readonly apiKey: string;
  readonly baseUrl: string;
}

export interface CredentialProviderRow {
  readonly slug: string;
  readonly baseUrl: string | null;
  readonly credentialRef: string | null;
}

const PREFIX = 'secret:';
const ENVIRONMENT_PREFIX = 'secret:environment/';

export async function resolveModelCredential(
  db: Db | Tx,
  vault: SecretProvider | null,
  tenantId: string,
  provider: CredentialProviderRow,
  environment: ModelProviderConfig | null,
): Promise<ModelCredential> {
  const ref = provider.credentialRef ?? '';

  if (ref.startsWith(ENVIRONMENT_PREFIX)) {
    if (environment === null || environment.slug !== provider.slug) {
      throw new ProtocolError(
        'PROVIDER_UNHEALTHY',
        `model provider ${provider.slug} refers to an environment credential that is not configured`,
      );
    }
    return {
      apiKey: environment.apiKey,
      baseUrl: provider.baseUrl ?? environment.baseUrl,
    };
  }

  if (!ref.startsWith(PREFIX)) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `model provider ${provider.slug} has no usable credential reference`,
    );
  }

  if (vault === null) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      'the vault is not available, so the model credential cannot be read',
    );
  }

  const secretId = ref.slice(PREFIX.length);
  const [secret] = await db
    .select({ vaultRef: tables.secretsMetadata.vaultRef })
    .from(tables.secretsMetadata)
    .where(
      and(
        eq(tables.secretsMetadata.id, secretId),
        eq(tables.secretsMetadata.tenantId, tenantId),
        isNull(tables.secretsMetadata.revokedAt),
      ),
    )
    .limit(1);

  if (secret === undefined) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `model provider ${provider.slug} credential is missing or revoked`,
    );
  }
  if (provider.baseUrl === null || provider.baseUrl.trim().length === 0) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `model provider ${provider.slug} has no base URL`,
    );
  }

  let material: string;
  try {
    material = await vault.read(secret.vaultRef);
  } catch {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `model provider ${provider.slug} credential could not be read from the vault`,
    );
  }
  if (material.trim().length === 0) {
    throw new ProtocolError(
      'PROVIDER_UNHEALTHY',
      `model provider ${provider.slug} credential is empty`,
    );
  }

  return { apiKey: material, baseUrl: provider.baseUrl };
}
