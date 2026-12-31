import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import {
  gatewayBaseUrlSchema,
  gatewayDisplayNameSchema,
  gatewayKindSchema,
  gatewayModelsSchema,
  type PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { newestCredentialVersion } from './model-gateway-document';

/*
 * CAN-10597 (G-1): the `local-model-gateway` family's document, the device AI
 * gateway (signed out or guest), as main's `local-model-gateway-store.ts`
 * holds it: the config and its kind, up to four keys keyed by endpoint, the
 * migration conflict notices and the kept-account choices. The vault holds
 * the plaintext key (`apiKey`) where main's file holds
 * `encryptedApiKeyBase64`. Only its codec lives here, for the family's
 * create-only seed; its custody and pure model are G-1b's.
 */

/** Owner recorded on a device key: there is no account behind it. */
export const LOCAL_MODEL_GATEWAY_ACCOUNT_ID = 'device';

export interface LocalModelGatewayCredential {
  apiKey: string;
  baseUrlAtSave: string;
  updatedAt: string;
  lastValidatedAt?: string;
  validated?: boolean;
  lastError?: string;
}

/** Main's stored config fields; the kind is stored only when set. */
interface StoredConfig {
  displayName: PersonalAiGatewayConfig['displayName'];
  baseUrl: PersonalAiGatewayConfig['baseUrl'];
  models: PersonalAiGatewayConfig['models'];
  enabled: boolean;
  onlyThisGateway: boolean;
  promptCachePassthrough: boolean;
  kind?: AiGatewayKind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

function storedCredential(value: unknown): LocalModelGatewayCredential | null {
  if (
    !isRecord(value) ||
    typeof value.apiKey !== 'string' ||
    value.apiKey.length === 0 ||
    typeof value.baseUrlAtSave !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    !optionalString(value.lastValidatedAt) ||
    !(value.validated === undefined || typeof value.validated === 'boolean') ||
    !optionalString(value.lastError)
  )
    return null;
  return {
    apiKey: value.apiKey,
    baseUrlAtSave: value.baseUrlAtSave,
    updatedAt: value.updatedAt,
    ...(typeof value.lastValidatedAt === 'string'
      ? { lastValidatedAt: value.lastValidatedAt }
      : {}),
    ...(typeof value.validated === 'boolean'
      ? { validated: value.validated }
      : {}),
    ...(typeof value.lastError === 'string'
      ? { lastError: value.lastError }
      : {}),
  };
}

/**
 * Main's stored config schema, field by field with the shared gateway field
 * schemas; unknown fields are dropped as main's `z.object` drops them, and a
 * kind this build doesn't know (written by a newer one) reads as none.
 */
function storedConfig(value: unknown): StoredConfig | null {
  if (!isRecord(value)) return null;
  const displayName = gatewayDisplayNameSchema.safeParse(value.displayName);
  const baseUrl =
    value.baseUrl === null
      ? null
      : gatewayBaseUrlSchema.safeParse(value.baseUrl);
  const models = gatewayModelsSchema.safeParse(value.models);
  const kind = gatewayKindSchema.safeParse(value.kind);
  if (
    !displayName.success ||
    (baseUrl !== null && !baseUrl.success) ||
    !models.success ||
    typeof value.enabled !== 'boolean' ||
    typeof value.onlyThisGateway !== 'boolean' ||
    typeof value.promptCachePassthrough !== 'boolean'
  )
    return null;
  return {
    displayName: displayName.data,
    baseUrl: baseUrl === null ? null : baseUrl.data,
    models: models.data,
    enabled: value.enabled,
    onlyThisGateway: value.onlyThisGateway,
    promptCachePassthrough: value.promptCachePassthrough,
    ...(kind.success ? { kind: kind.data } : {}),
  };
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  return entries.every(([, entry]) => typeof entry === 'string')
    ? Object.fromEntries(
        entries.flatMap(([key, entry]) =>
          typeof entry === 'string' ? [[key, entry]] : [],
        ),
      )
    : null;
}

export interface LocalModelGatewayDocument {
  version: 1;
  organizationId: string;
  config?: StoredConfig;
  /** Keyed by normalized endpoint. */
  credentials: Record<string, LocalModelGatewayCredential>;
  /** Device-config revision last reported per account (migration conflict). */
  conflictNotices: Record<string, string>;
  /** Device-config revision per account whose own gateway the user kept. */
  keptAccountGateway: Record<string, string>;
  /**
   * The newest key version the device has held, kept across clears (main's
   * file has none), so a late 401 never matches a key saved after a clear.
   */
  lastCredentialVersion?: string;
}

/**
 * The document, or null for anything else: whole or nothing. Unlike main's
 * lenient read, a config or key that doesn't parse refuses the whole
 * document, so a corrupt file (which main keeps aside) is never seeded.
 */
export function parseLocalModelGatewayDocument(
  text: string,
): LocalModelGatewayDocument | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.organizationId !== 'string' ||
    !optionalString(value.lastCredentialVersion)
  )
    return null;
  const organizationId = normalizeUuid(value.organizationId);
  const conflictNotices = stringRecord(value.conflictNotices);
  const keptAccountGateway = stringRecord(value.keptAccountGateway);
  if (!organizationId || !conflictNotices || !keptAccountGateway) return null;
  let config: StoredConfig | undefined;
  if (value.config !== undefined) {
    const parsed = storedConfig(value.config);
    if (!parsed) return null;
    config = parsed;
  }
  if (value.credentials !== undefined && !isRecord(value.credentials))
    return null;
  const credentials: Record<string, LocalModelGatewayCredential> = {};
  for (const [endpoint, record] of Object.entries(value.credentials ?? {})) {
    const parsed = storedCredential(record);
    const normalized = normalizeModelGatewayBaseUrl(endpoint);
    if (!parsed || normalized === null) return null;
    credentials[normalized] = parsed;
  }
  // Derived on read, so the next write keeps the mark even if it clears.
  const lastCredentialVersion = newestCredentialVersion([
    typeof value.lastCredentialVersion === 'string'
      ? value.lastCredentialVersion
      : undefined,
    ...Object.values(credentials).map((record) => record.updatedAt),
  ]);
  return {
    version: 1,
    organizationId,
    ...(config ? { config } : {}),
    credentials,
    conflictNotices,
    keptAccountGateway,
    ...(lastCredentialVersion === undefined ? {} : { lastCredentialVersion }),
  };
}

export function encodeLocalModelGatewayDocument(
  document: LocalModelGatewayDocument,
): string {
  return JSON.stringify(document);
}
