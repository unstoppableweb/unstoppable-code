import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { localGatewayConfigSchema as storedConfigSchema } from '@canopy/protocol/canopy-core';

export const LOCAL_MODEL_GATEWAY_ACCOUNT_ID = 'device';

const storedCredentialSchema = z.object({
  encryptedApiKeyBase64: z.string().min(1),
  baseUrlAtSave: z.string(),
  updatedAt: z.string(),
  lastValidatedAt: z.string().optional(),
  validated: z.boolean().optional(),
  lastError: z.string().optional(),
});
export type StoredCredential = z.output<typeof storedCredentialSchema>;

const storedFileSchema = z.object({
  version: z.literal(1),
  organizationId: z.string(),
  config: z.unknown().optional(),
  credentials: z.record(z.string(), z.unknown()).optional(),
  conflictNotices: z.record(z.string(), z.string()).optional(),
  keptAccountGateway: z.record(z.string(), z.string()).optional(),
});

export type LocalModelGatewayErrorCode =
  | 'invalid'
  | 'stale_scope'
  | 'stale_revision';

export class LocalModelGatewayError extends Error {
  constructor(readonly code: LocalModelGatewayErrorCode) {
    super(
      code === 'invalid'
        ? 'AI gateway configuration is invalid.'
        : 'AI gateway settings changed. Reload before saving.',
    );
    this.name = 'LocalModelGatewayError';
  }
}

let provisionalId: string | undefined;
export function provisionalLocalGatewayId(): string {
  return (provisionalId ??= randomUUID());
}

function salvageOrganizationId(raw: string): string | null {
  try {
    const value = z
      .object({ organizationId: z.string() })
      .safeParse(JSON.parse(raw));
    return value.success ? normalizeUuid(value.data.organizationId) : null;
  } catch {
    return null;
  }
}

export function readLocalModelGatewaySeedFields(raw: string):
  | {
      readonly kind: 'file';
      readonly organizationId: string;
      readonly config?: unknown;
      readonly credentials: readonly (readonly [string, StoredCredential])[];
      readonly conflictNotices: Readonly<Record<string, string>>;
      readonly keptAccountGateway: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'corrupt'; readonly organizationId: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  const file = storedFileSchema.safeParse(value);
  const organizationId = file.success
    ? normalizeUuid(file.data.organizationId)
    : null;
  if (!file.success || !organizationId)
    return {
      kind: 'corrupt',
      organizationId: salvageOrganizationId(raw) ?? provisionalLocalGatewayId(),
    };
  const credentials: (readonly [string, StoredCredential])[] = [];
  for (const [endpoint, record] of Object.entries(
    file.data.credentials ?? {},
  )) {
    const parsed = storedCredentialSchema.safeParse(record);
    if (parsed.success && normalizeModelGatewayBaseUrl(endpoint))
      credentials.push([endpoint, parsed.data]);
  }
  return {
    kind: 'file',
    organizationId,
    ...(storedConfigSchema.safeParse(file.data.config).success
      ? { config: file.data.config }
      : {}),
    credentials,
    conflictNotices: file.data.conflictNotices ?? {},
    keptAccountGateway: file.data.keptAccountGateway ?? {},
  };
}

export function resetLocalModelGatewayStoreForTests(): void {
  provisionalId = undefined;
}
