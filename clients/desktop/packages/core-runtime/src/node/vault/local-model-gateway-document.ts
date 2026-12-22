import { createHash } from 'node:crypto';
import {
  MODEL_GATEWAY_MAX_BASE_URL_LENGTH,
  normalizeModelGatewayBaseUrl,
} from '@canopy/protocol/canopy-server';
import {
  gatewayBaseUrlSchema,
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
  issueCredentialVersion,
  MODEL_GATEWAY_REJECTION_ERROR,
  newestCredentialVersion,
} from './model-gateway-document';

/*
 * CAN-10597 (G-1): the `local-model-gateway` family's document, the device AI
 * gateway (signed out or guest), and its pure model, ported from Electron
 * main's `local-model-gateway-store.ts` unchanged in meaning: the config and
 * its kind, up to four keys keyed by endpoint, the migration conflict notices
 * and the kept-account choices. The vault holds the plaintext key (`apiKey`)
 * where main's file holds `encryptedApiKeyBase64`; the revision is computed
 * exactly as main computes it, so a revision read from either matches.
 */

/** Owner recorded on a device key: there is no account behind it. */
export const LOCAL_MODEL_GATEWAY_ACCOUNT_ID = 'device';

/** Keep a few staged endpoints, so an abandoned connect cannot grow the file. */
const MAX_STORED_CREDENTIALS = 4;

export interface LocalModelGatewayCredential {
  apiKey: string;
  baseUrlAtSave: string;
  /**
   * The key's credential version: after every version the device has held,
   * cleared keys' included, so a late 401 names this key alone.
   */
  updatedAt: string;
  /**
   * When it was saved (main's `updatedAt`): `now`, but after the keys the
   * device holds, never the cleared ones a clock running ahead left in the
   * version mark. What adoption compares (CAN-10670); absent on a key main
   * saved, whose `updatedAt` is that time.
   */
  savedAt?: string;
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

/**
 * A device URL as stored (CAN-10670): normalized once, when it was written,
 * and never again. Each normalization strips one more trailing `/v1`, so
 * normalizing on read would move a URL typed with repeated `/v1` segments
 * off the endpoint its key was probed and filed at. Undefined when unusable.
 */
function storedBaseUrl(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' &&
    value.length <= MODEL_GATEWAY_MAX_BASE_URL_LENGTH &&
    normalizeModelGatewayBaseUrl(value) !== null
    ? value
    : undefined;
}

/** Main's update-time URL rule: the shared schema's normalization. */
function updatedBaseUrl(value: unknown): string | null | undefined {
  if (value === null) return null;
  const parsed = gatewayBaseUrlSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Main's stored config schema, field by field with the shared gateway field
 * schemas; unknown fields are dropped as main's `z.object` drops them, and a
 * kind this build doesn't know (written by a newer one) reads as none. The
 * URL goes through `baseUrlOf`: main's normalization on an update, as stored
 * on a read.
 */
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
  /** Keyed by the endpoint as normalized when the key was saved. */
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
    const parsed = storedConfig(value.config, storedBaseUrl);
    if (!parsed) return null;
    config = parsed;
  }
  if (value.credentials !== undefined && !isRecord(value.credentials))
    return null;
  const credentials: Record<string, LocalModelGatewayCredential> = {};
  for (const [endpoint, record] of Object.entries(value.credentials ?? {})) {
    const parsed = storedCredential(record);
    if (!parsed || storedBaseUrl(endpoint) === undefined) return null;
    credentials[endpoint] = parsed;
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

/**
 * Main's file as the record to seed (CAN-10670), or null when the record
 * would not parse: each URL normalized once, as main's read sees it after a
 * restart, and never again once seeded. Where two of main's endpoints
 * normalize to one, only the newer key is kept, by its version (main's read
 * keeps the later in the file; that one again on a tie or an unparsed
 * version), so a record never mixes two keys' fields.
 */
export function decodeLocalModelGatewaySeed(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  // A URL that doesn't normalize is kept, so the parse refuses it.
  const once = (url: unknown): unknown =>
    typeof url === 'string' ? (normalizeModelGatewayBaseUrl(url) ?? url) : url;
  const version = (entry: unknown): number =>
    isRecord(entry) && typeof entry.updatedAt === 'string'
      ? Date.parse(entry.updatedAt)
      : Number.NaN;
  const seeded: Record<string, unknown> = { ...value };
  if (isRecord(value.config))
    seeded.config = { ...value.config, baseUrl: once(value.config.baseUrl) };
  if (isRecord(value.credentials)) {
    // A Map, so an endpoint named `__proto__` stays an entry the parse
    // refuses instead of an assignment that drops it.
    const credentials = new Map<string, unknown>();
    for (const [endpoint, record] of Object.entries(value.credentials)) {
      const key = normalizeModelGatewayBaseUrl(endpoint) ?? endpoint;
      if (version(credentials.get(key)) > version(record)) continue;
      credentials.set(
        key,
        isRecord(record)
          ? { ...record, baseUrlAtSave: once(record.baseUrlAtSave) }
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

/** The device config's revision, or `absent` before the first save. */
export function localModelGatewayRevision(
  document: LocalModelGatewayDocument,
): string {
  return document.config ? revisionOf(document.config) : 'absent';
}

/** The config as the strict shared shape; its kind travels beside it. */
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

/**
 * Hosts of the configured URL and of every endpoint holding a key, for the
 * local-only egress guard (docs/local-only-build.md).
 */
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
    } catch {
      // Not a URL; nothing to allow.
    }
  }
  return hosts;
}

function nextConfig(
  current: StoredConfig | undefined,
  patch: GatewayPatch,
  /** The patch's URL names a stored endpoint, as stored. */
  storedPatchUrl: boolean,
): StoredConfig {
  const baseUrl =
    patch.baseUrl === undefined ? (current?.baseUrl ?? null) : patch.baseUrl;
  // Only a new URL this update writes is normalized, once more as main's
  // stored schema does; a kept or stored URL stays as stored, on its key's
  // endpoint.
  const storedUrl =
    patch.baseUrl === undefined || storedPatchUrl
      ? baseUrl
      : updatedBaseUrl(patch.baseUrl);
  // Main's preset rule, with the URL compared as stored: a patch URL that
  // lands on the configured URL keeps the preset, as an unchanged URL does.
  const kind = nextAiGatewayKind(
    storedUrl === (current?.baseUrl ?? null)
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
      baseUrl: storedUrl,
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
  // Same rule as the hosted gateway: an enabled gateway needs a URL and models.
  if (next.enabled && (next.baseUrl === null || next.models.length === 0))
    throw new LocalModelGatewayError('invalid');
  return next;
}

/**
 * Apply a gateway-only patch with the contract of
 * `account.settings.ai-gateway.update` (main's `updateLocalModelGateway`).
 * Clearing `baseUrl` removes the gateway and deletes its keys.
 */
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
  // The schema normalized the URL once; one that names a stored endpoint
  // as sent (what a read returns) is that endpoint, as stored.
  const sent = isRecord(raw) ? raw.baseUrl : undefined;
  const stored =
    typeof sent === 'string' &&
    isStoredLocalModelGatewayEndpoint(document, sent);
  const config = nextConfig(
    document.config,
    stored ? { ...input.data, baseUrl: sent } : input.data,
    stored,
  );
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

/**
 * Remove the device gateway and its keys after it moved to an account (main's
 * `clearLocalModelGateway`), keeping the version high-water mark. False when
 * the config changed from `expectedRevision` meanwhile.
 */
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

/**
 * The device clear after an adoption (CAN-10670): main's clear, fenced by the
 * config revision, but only `copied` (the key the account's copy came from)
 * and keys saved no later than it go. A key saved after it, for any endpoint,
 * or whose order against it is unknown, stays: the config revision doesn't
 * move when a key is staged, so it can't tell whether the caller saw one.
 */
export function applyLocalModelGatewayAdoptionClear(
  document: LocalModelGatewayDocument,
  expectedRevision: string,
  copied: LocalModelGatewayCredential,
): boolean {
  // Device versions only grow, whatever the clock did.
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

/**
 * Whether a caller's URL names a stored device endpoint (the config's URL or
 * a key's endpoint) exactly as stored, as reads return it byte for byte.
 */
export function isStoredLocalModelGatewayEndpoint(
  document: LocalModelGatewayDocument,
  url: string,
): boolean {
  return (
    url === document.config?.baseUrl ||
    Object.keys(document.credentials).includes(url)
  );
}

/**
 * The device endpoint a caller's URL names (CAN-10670): a stored one exactly
 * as stored, else the URL normalized once. Normalizing a stored URL again
 * would strip another trailing `/v1` and name a different endpoint. Null when
 * the URL doesn't normalize.
 */
export function localModelGatewayEndpoint(
  document: LocalModelGatewayDocument,
  url: string,
): string | null {
  return isStoredLocalModelGatewayEndpoint(document, url)
    ? url
    : normalizeModelGatewayBaseUrl(url);
}

/**
 * What a device save's probe relied on (CAN-10670), one snapshot that both
 * of its outcomes are checked against: the endpoint it probed, where the key
 * is filed; the config's URL then (null config: none); the config's preset at
 * that endpoint (null: none, so the probe auto-detected), absent when the
 * caller named its own; and the keys the device held.
 */
export interface LocalModelGatewayBinding {
  readonly endpoint: string;
  readonly config: { readonly baseUrl: string | null } | null;
  readonly preset?: AiGatewayKind | null;
  /**
   * The device keys' endpoints and versions. Versions are never reissued,
   * so every write that removes or replaces a key changes it; an update to
   * the name, models or `enabled` doesn't.
   */
  readonly credentialGeneration: string;
}

/** The binding a probe of `endpoint` relies on in `document` now. */
export function localModelGatewayBinding(
  document: LocalModelGatewayDocument,
  endpoint: string,
): Required<LocalModelGatewayBinding> {
  const { config } = document;
  return {
    endpoint,
    config: config ? { baseUrl: config.baseUrl } : null,
    // A switched-off gateway's preset counts too: the probe auto-detected
    // past it, and the commit would file the key under it.
    preset: config?.baseUrl === endpoint ? (config.kind ?? null) : null,
    credentialGeneration: JSON.stringify(
      Object.entries(document.credentials)
        .map(([key, record]) => [key, record.updatedAt])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}

/**
 * Whether a probe's verdict still holds (CAN-10670), for either outcome:
 * `current` (the binding now) probes the same endpoint and nothing the probe
 * relied on changed. A change to the name, models or `enabled` moves no key,
 * so it never refuses the save.
 */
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

/** {@link localModelGatewayBindingMatches} for a commit that files at `url`. */
export function localModelGatewayBindingHolds(
  document: LocalModelGatewayDocument,
  binding: LocalModelGatewayBinding,
  url: string,
): boolean {
  const endpoint = localModelGatewayEndpoint(document, url);
  return (
    endpoint !== null &&
    localModelGatewayBindingMatches(
      localModelGatewayBinding(document, endpoint),
      binding,
    )
  );
}

/**
 * The key for `endpoint` (from {@link localModelGatewayEndpoint}), else for
 * the configured URL as stored.
 */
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

/**
 * Store a key for an endpoint (main's `saveLocalModelGatewayCredential`); a
 * different endpoint than the config's is staged beside it. An empty key
 * deletes every device key. A URL that names a stored endpoint is that
 * endpoint; any other is normalized here, once, as main's store does, and
 * every later read takes it as stored.
 */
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
  const endpoint = localModelGatewayEndpoint(document, input.baseUrlAtSave);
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

/**
 * Record a 401 against the device key of this exact endpoint and version; a
 * key saved since is never touched. True when one was marked.
 */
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
