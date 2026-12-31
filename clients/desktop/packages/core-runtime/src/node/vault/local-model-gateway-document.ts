import { createHash } from 'node:crypto';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  normalizeModelGatewayBaseUrl,
} from '@canopy/protocol/canopy-server';
import {
  gatewayDisplayNameSchema,
  gatewayKindSchema,
  gatewayModelsSchema,
  personalAiGatewayUpdateSchema,
  type PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
import {
  nextAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import {
  accountUsesDeviceModelGateway,
  issueCredentialVersion,
  MODEL_GATEWAY_REJECTION_ERROR,
  modelGatewayLeaseSelection,
  newestCredentialVersion,
  type ModelGatewayOwnerFields,
  type ModelGatewayRejectionIdentity,
} from './model-gateway-document';

export const LOCAL_MODEL_GATEWAY_ACCOUNT_ID = 'device';

export function modelGatewayLeaseAdmits(
  owner: ModelGatewayOwnerFields | null,
  request: { readonly organizationId: string; readonly gatewayId?: string },
  rejection: Pick<
    ModelGatewayRejectionIdentity,
    'accountId' | 'endpoint' | 'gatewayId'
  >,
): boolean {
  if (rejection.accountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID)
    return accountUsesDeviceModelGateway(owner);
  const selected = modelGatewayLeaseSelection(owner, request);
  if (selected === null) return false;
  const gatewayId = (id: string | undefined | null): string | null =>
    id === undefined || id === null ? null : (normalizeUuid(id) ?? id);
  const sameGateway =
    rejection.gatewayId === null
      ? selected.slot.legacy
      : gatewayId(rejection.gatewayId) === gatewayId(selected.slot.gatewayId);
  return (
    sameGateway &&
    selected.slot.accountId === rejection.accountId &&
    (selected.endpoint === null || selected.endpoint === rejection.endpoint)
  );
}

const MAX_STORED_CREDENTIALS = 4;

export interface LocalModelGatewayCredential {
  apiKey: string;
  baseUrlAtSave: string;
  updatedAt: string;
  savedAt?: string;
  lastValidatedAt?: string;
  validated?: boolean;
  lastError?: string;
}

interface StoredConfig {
  displayName: PersonalAiGatewayConfig['displayName'];
  baseUrl: PersonalAiGatewayConfig['baseUrl'];
  models: PersonalAiGatewayConfig['models'];
  enabled: boolean;
  onlyThisGateway: boolean;
  promptCachePassthrough: boolean;
  kind?: AiGatewayKind;
}

type GatewayPatch = ReturnType<typeof personalAiGatewayUpdateSchema.parse>;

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
    !optionalString(value.savedAt) ||
    !optionalString(value.lastValidatedAt) ||
    !(value.validated === undefined || typeof value.validated === 'boolean') ||
    !optionalString(value.lastError)
  )
    return null;
  return {
    apiKey: value.apiKey,
    baseUrlAtSave: value.baseUrlAtSave,
    updatedAt: value.updatedAt,
    ...(typeof value.savedAt === 'string' ? { savedAt: value.savedAt } : {}),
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

function storedBaseUrl(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' &&
    value.length <= MODEL_GATEWAY_MAX_BASE_URL_LENGTH
    ? (normalizeModelGatewayBaseUrl(value) ?? undefined)
    : undefined;
}

function credentialVersion(record: { readonly updatedAt: string }): number {
  return Date.parse(record.updatedAt);
}

function storedConfig(
  value: unknown,
  baseUrlOf: (value: unknown) => string | null | undefined,
): StoredConfig | null {
  if (!isRecord(value)) return null;
  const displayName = gatewayDisplayNameSchema.safeParse(value.displayName);
  const baseUrl = baseUrlOf(value.baseUrl);
  const models = gatewayModelsSchema.safeParse(value.models);
  const kind = gatewayKindSchema.safeParse(value.kind);
  if (
    !displayName.success ||
    baseUrl === undefined ||
    !models.success ||
    typeof value.enabled !== 'boolean' ||
    typeof value.onlyThisGateway !== 'boolean' ||
    typeof value.promptCachePassthrough !== 'boolean'
  )
    return null;
  return {
    displayName: displayName.data,
    baseUrl,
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
  credentials: Record<string, LocalModelGatewayCredential>;
  conflictNotices: Record<string, string>;
  keptAccountGateway: Record<string, string>;
  lastCredentialVersion?: string;
}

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

export function emptyLocalModelGatewayDocument(
  organizationId: string,
): LocalModelGatewayDocument {
  return {
    version: 1,
    organizationId,
    credentials: {},
    conflictNotices: {},
    keptAccountGateway: {},
  };
}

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
    const parsed = storedConfig(value.config, storedBaseUrl);
    if (!parsed) return null;
    config = parsed;
  }
  if (value.credentials !== undefined && !isRecord(value.credentials))
    return null;
  const credentials: Record<string, LocalModelGatewayCredential> = {};
  for (const [stored, record] of Object.entries(value.credentials ?? {})) {
    const parsed = storedCredential(record);
    const endpoint = storedBaseUrl(stored);
    if (!parsed || !endpoint) return null;
    const held = credentials[endpoint];
    if (held && credentialVersion(held) > credentialVersion(parsed)) continue;
    credentials[endpoint] = {
      ...parsed,
      baseUrlAtSave:
        normalizeModelGatewayBaseUrl(parsed.baseUrlAtSave) ??
        parsed.baseUrlAtSave,
    };
  }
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

export function decodeLocalModelGatewaySeed(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const canonical = (url: unknown): unknown =>
    typeof url === 'string' ? (normalizeModelGatewayBaseUrl(url) ?? url) : url;
  const version = (entry: unknown): number =>
    isRecord(entry) && typeof entry.updatedAt === 'string'
      ? Date.parse(entry.updatedAt)
      : Number.NaN;
  const seeded: Record<string, unknown> = { ...value };
  if (isRecord(value.config))
    seeded.config = {
      ...value.config,
      baseUrl: canonical(value.config.baseUrl),
    };
  if (isRecord(value.credentials)) {
    const credentials = new Map<string, unknown>();
    for (const [endpoint, record] of Object.entries(value.credentials)) {
      const key = normalizeModelGatewayBaseUrl(endpoint) ?? endpoint;
      if (version(credentials.get(key)) > version(record)) continue;
      credentials.set(
        key,
        isRecord(record)
          ? { ...record, baseUrlAtSave: canonical(record.baseUrlAtSave) }
          : record,
      );
    }
    seeded.credentials = Object.fromEntries(credentials);
  }
  const encoded = JSON.stringify(seeded);
  return parseLocalModelGatewayDocument(encoded) ? encoded : null;
}

export function encodeLocalModelGatewayDocument(
  document: LocalModelGatewayDocument,
): string {
  return JSON.stringify(document);
}

function revisionOf(config: StoredConfig): string {
  const fields = Object.fromEntries(
    Object.entries(config).sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function localModelGatewayRevision(
  document: LocalModelGatewayDocument,
): string {
  return document.config ? revisionOf(document.config) : 'absent';
}

export function projectLocalModelGatewayConfig(
  document: LocalModelGatewayDocument,
): PersonalAiGatewayConfig | null {
  if (!document.config) return null;
  const { config } = document;
  return {
    organizationId: document.organizationId,
    displayName: config.displayName,
    baseUrl: config.baseUrl,
    models: config.models,
    enabled: config.enabled,
    onlyThisGateway: config.onlyThisGateway,
    promptCachePassthrough: config.promptCachePassthrough,
    revision: revisionOf(config),
  };
}

export function localModelGatewayKind(
  document: LocalModelGatewayDocument,
): AiGatewayKind | null {
  return document.config?.kind ?? null;
}

export function localModelGatewayHosts(
  document: LocalModelGatewayDocument,
): string[] {
  const hosts: string[] = [];
  for (const value of [
    document.config?.baseUrl ?? null,
    ...Object.keys(document.credentials),
  ]) {
    if (!value) continue;
    try {
      hosts.push(new URL(value).hostname);
    } catch {}
  }
  return hosts;
}

function nextConfig(
  current: StoredConfig | undefined,
  patch: GatewayPatch,
): StoredConfig {
  const baseUrl =
    patch.baseUrl === undefined ? (current?.baseUrl ?? null) : patch.baseUrl;
  const kind = nextAiGatewayKind(
    baseUrl === (current?.baseUrl ?? null)
      ? { ...(patch.kind !== undefined && { kind: patch.kind }) }
      : patch,
    current?.baseUrl ?? null,
    current?.kind ?? null,
    baseUrl,
  );
  const next = storedConfig(
    {
      displayName:
        patch.displayName === undefined
          ? (current?.displayName ?? null)
          : patch.displayName,
      baseUrl,
      ...(kind ? { kind } : {}),
      models: patch.models ?? current?.models ?? [],
      enabled: patch.enabled ?? current?.enabled ?? false,
      onlyThisGateway:
        patch.onlyThisGateway ?? current?.onlyThisGateway ?? false,
      promptCachePassthrough:
        patch.promptCachePassthrough ?? current?.promptCachePassthrough ?? true,
    },
    storedBaseUrl,
  );
  if (!next) throw new LocalModelGatewayError('invalid');
  if (next.enabled && (next.baseUrl === null || next.models.length === 0))
    throw new LocalModelGatewayError('invalid');
  return next;
}

export function applyLocalModelGatewayUpdate(
  document: LocalModelGatewayDocument,
  raw: unknown,
): PersonalAiGatewayConfig {
  const input = personalAiGatewayUpdateSchema.safeParse(raw);
  if (!input.success) throw new LocalModelGatewayError('invalid');
  if (
    normalizeUuid(input.data.expectedOrganizationId) !== document.organizationId
  )
    throw new LocalModelGatewayError('stale_scope');
  if (localModelGatewayRevision(document) !== input.data.expectedRevision)
    throw new LocalModelGatewayError('stale_revision');
  const previousEndpoint = document.config?.baseUrl ?? null;
  const config = nextConfig(document.config, input.data);
  document.config = config;
  const endpoint = config.baseUrl;
  if (endpoint === null) {
    document.credentials = {};
  } else if (endpoint !== previousEndpoint) {
    const active = document.credentials[endpoint];
    document.credentials = active ? { [endpoint]: active } : {};
  }
  const projected = projectLocalModelGatewayConfig(document);
  if (!projected) throw new LocalModelGatewayError('invalid');
  return projected;
}

export function applyLocalModelGatewayClear(
  document: LocalModelGatewayDocument,
  expectedRevision: string,
): boolean {
  if (!document.config || revisionOf(document.config) !== expectedRevision)
    return false;
  delete document.config;
  document.credentials = {};
  document.conflictNotices = {};
  document.keptAccountGateway = {};
  return true;
}

export function applyLocalModelGatewayAdoptionClear(
  document: LocalModelGatewayDocument,
  expectedRevision: string,
  copied: LocalModelGatewayCredential,
): boolean {
  const copiedVersion = Date.parse(copied.updatedAt);
  const kept = Object.fromEntries(
    Object.entries(document.credentials).filter(
      ([, record]) =>
        record !== copied && !(Date.parse(record.updatedAt) <= copiedVersion),
    ),
  );
  if (!applyLocalModelGatewayClear(document, expectedRevision)) return false;
  document.credentials = kept;
  return true;
}

export interface LocalModelGatewayBinding {
  readonly endpoint: string;
  readonly config: { readonly baseUrl: string | null } | null;
  readonly preset?: AiGatewayKind | null;
  readonly credentialGeneration: string;
}

export function localModelGatewayBinding(
  document: LocalModelGatewayDocument,
  endpoint: string,
): Required<LocalModelGatewayBinding> {
  const { config } = document;
  return {
    endpoint,
    config: config ? { baseUrl: config.baseUrl } : null,
    preset: config?.baseUrl === endpoint ? (config.kind ?? null) : null,
    credentialGeneration: JSON.stringify(
      Object.entries(document.credentials)
        .map(([key, record]) => [key, record.updatedAt])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}

export function localModelGatewayBindingMatches(
  current: LocalModelGatewayBinding,
  probed: LocalModelGatewayBinding,
): boolean {
  return (
    current.endpoint === probed.endpoint &&
    (current.config === null
      ? probed.config === null
      : probed.config !== null &&
        current.config.baseUrl === probed.config.baseUrl) &&
    (probed.preset === undefined || current.preset === probed.preset) &&
    current.credentialGeneration === probed.credentialGeneration
  );
}

export function localModelGatewayBindingHolds(
  document: LocalModelGatewayDocument,
  binding: LocalModelGatewayBinding,
  url: string,
): boolean {
  const endpoint = normalizeModelGatewayBaseUrl(url);
  return (
    endpoint !== null &&
    localModelGatewayBindingMatches(
      localModelGatewayBinding(document, endpoint),
      binding,
    )
  );
}

export function localModelGatewayCredentialFor(
  document: LocalModelGatewayDocument,
  endpoint: string | null = document.config?.baseUrl ?? null,
): {
  readonly endpoint: string;
  readonly record: LocalModelGatewayCredential;
} | null {
  if (endpoint === null) return null;
  const record = document.credentials[endpoint];
  return record ? { endpoint, record } : null;
}

export function applyLocalModelGatewaySave(
  document: LocalModelGatewayDocument,
  input: {
    readonly apiKey: string;
    readonly baseUrlAtSave: string;
    readonly lastValidatedAt?: string;
    readonly validated?: boolean;
    readonly lastError?: string;
  },
  now: Date,
): 'saved' | 'cleared' {
  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    document.credentials = {};
    return 'cleared';
  }
  const endpoint = normalizeModelGatewayBaseUrl(input.baseUrlAtSave);
  if (!endpoint) throw new LocalModelGatewayError('invalid');
  const held = Object.values(document.credentials);
  const updatedAt = issueCredentialVersion(
    document,
    held.map((record) => record.updatedAt),
    now,
  );
  const previousTimes = held
    .map((record) => Date.parse(record.savedAt ?? record.updatedAt))
    .filter(Number.isFinite);
  const savedAt = new Date(
    Math.max(now.getTime(), ...previousTimes.map((time) => time + 1)),
  ).toISOString();
  document.credentials[endpoint] = {
    apiKey,
    baseUrlAtSave: endpoint,
    updatedAt,
    savedAt,
    ...(input.lastValidatedAt
      ? { lastValidatedAt: input.lastValidatedAt }
      : {}),
    ...(input.validated === undefined ? {} : { validated: input.validated }),
    ...(input.lastError ? { lastError: input.lastError } : {}),
  };
  const active = document.config?.baseUrl ?? null;
  Object.entries(document.credentials)
    .filter(([key]) => key !== active)
    .sort(([, a], [, b]) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(MAX_STORED_CREDENTIALS - 1)
    .forEach(([key]) => {
      if (key !== endpoint) delete document.credentials[key];
    });
  return 'saved';
}

export function applyLocalModelGatewayRejection(
  document: LocalModelGatewayDocument,
  identity: { readonly endpoint: string; readonly credentialVersion: string },
  now: Date,
): boolean {
  const record = document.credentials[identity.endpoint];
  if (!record || record.updatedAt !== identity.credentialVersion) return false;
  record.lastError = MODEL_GATEWAY_REJECTION_ERROR;
  record.validated = false;
  record.lastValidatedAt = now.toISOString();
  return true;
}
