import { createHash } from 'node:crypto';
import {
  AI_GATEWAY_LIST_CAPABILITY,
  normalizeModelGatewayBaseUrl,
  type CanopyOrgEnforcedSettings,
} from '@canopy/protocol/canopy-server';
import { normalizeCanopyOrganizationSummaries } from '@canopy/protocol/canopy-server/account-snapshot';
import {
  modelGatewayAccountFields,
  type ModelGatewayAccountFields,
} from '@canopy/protocol/canopy-server/org-enforced-parsing';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { normalizePersonalOrganizationId } from '@canopy/protocol/workspace-context';
import type { CloudAccountRecord } from '../cloud-account/record';

/*
 * CAN-10597 (G-1): the `model-gateway` family's document and the pure slot
 * model, ported from Electron main's `model-gateway-credential-store.ts`
 * unchanged in meaning (CAN-10012 slots, staged endpoints, the default-slot
 * move, the removed-gateway clears, claim-legacy and adopt). The vault holds
 * the plaintext: every record carries `apiKey` where main's file carries
 * `encryptedApiKeyBase64`. Main keeps its own copy until G-2 retires it.
 */

/** One stored key, keyed in the document exactly as main keys it. */
export interface ModelGatewayRecord {
  accountId: string;
  organizationId: string;
  apiKey: string;
  baseUrlAtSave: string;
  /**
   * The key's credential version: strictly after every version the whole
   * document held, so a lease's rejection names this key alone.
   */
  updatedAt: string;
  /**
   * When it was saved, ordered within its slot only (main's `updatedAt`):
   * `now`, but after the slot's other keys. No other slot's save moves it,
   * so it is what adopting the device key compares (CAN-10670). Absent on a
   * key main saved, whose `updatedAt` is that time.
   */
  savedAt?: string;
  /**
   * On a key adoption copied from the device (CAN-10670): the device key's
   * credential version, which identifies it, so a retry recognizes its own
   * copy whatever either clock did. Absent on every other key.
   */
  adoptedFrom?: string;
  lastValidatedAt?: string;
  /** A successful validation, independent of routing rejection state. */
  validated?: boolean;
  lastError?: string;
  /** The gateway the key was saved for (CAN-10012); absent on older keys. */
  gatewayId?: string;
  /**
   * Set when the legacy claim named the gateway on a key saved without one
   * (main's file has none): a lease issued before it named the key with a
   * null gateway, and that rejection still matches it.
   */
  claimedFromLegacy?: true;
}

/** The whole account file, every account's slots. */
export interface ModelGatewayDocument {
  version: 2;
  records: Record<string, ModelGatewayRecord>;
  /**
   * The newest credential version the document has held, kept across clears
   * (main's file has none): a new key's version is always later, so a late
   * 401 for a cleared key never matches a key saved after it.
   */
  lastCredentialVersion?: string;
}

export function emptyModelGatewayDocument(): ModelGatewayDocument {
  return { version: 2, records: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

/** The newest of these versions, or undefined when none is a time. */
export function newestCredentialVersion(
  versions: Iterable<string | undefined>,
): string | undefined {
  let newest = -Infinity;
  for (const version of versions) {
    const time = version === undefined ? NaN : Date.parse(version);
    if (Number.isFinite(time) && time > newest) newest = time;
  }
  return Number.isFinite(newest) ? new Date(newest).toISOString() : undefined;
}

/**
 * Issue a new key's version: `now`, but strictly after every version the
 * document has held (its high-water mark and its current keys); recorded as
 * the new high-water mark.
 */
export function issueCredentialVersion(
  document: { lastCredentialVersion?: string },
  held: Iterable<string | undefined>,
  now: Date,
): string {
  const newest = newestCredentialVersion([
    document.lastCredentialVersion,
    ...held,
  ]);
  const floor = newest === undefined ? NaN : Date.parse(newest) + 1;
  const version = new Date(
    Number.isFinite(floor) ? Math.max(now.getTime(), floor) : now.getTime(),
  ).toISOString();
  document.lastCredentialVersion = version;
  return version;
}

/**
 * When a key was saved in its slot's own order (CAN-10670): `savedAt`, else
 * `updatedAt` for a key main saved, whose `updatedAt` is exactly that.
 */
function modelGatewaySavedAt(record: ModelGatewayRecord): number {
  return Date.parse(record.savedAt ?? record.updatedAt);
}

/** `now`, but strictly after every key the slot holds: main's save time. */
function slotSaveTime(
  owned: Iterable<readonly [string, ModelGatewayRecord]>,
  now: Date,
): string {
  const times = Array.from(owned, ([, record]) =>
    modelGatewaySavedAt(record),
  ).filter(Number.isFinite);
  return new Date(
    Math.max(now.getTime(), ...times.map((time) => time + 1)),
  ).toISOString();
}

function storedRecord(value: unknown): ModelGatewayRecord | null {
  if (
    !isRecord(value) ||
    typeof value.accountId !== 'string' ||
    typeof value.organizationId !== 'string' ||
    typeof value.apiKey !== 'string' ||
    typeof value.baseUrlAtSave !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    !optionalString(value.savedAt) ||
    !optionalString(value.adoptedFrom) ||
    !optionalString(value.lastValidatedAt) ||
    !(value.validated === undefined || typeof value.validated === 'boolean') ||
    !optionalString(value.lastError) ||
    !optionalString(value.gatewayId) ||
    !(value.claimedFromLegacy === undefined || value.claimedFromLegacy === true)
  )
    return null;
  return {
    accountId: value.accountId,
    organizationId: value.organizationId,
    apiKey: value.apiKey,
    baseUrlAtSave: value.baseUrlAtSave,
    updatedAt: value.updatedAt,
    ...(typeof value.savedAt === 'string' ? { savedAt: value.savedAt } : {}),
    ...(typeof value.adoptedFrom === 'string'
      ? { adoptedFrom: value.adoptedFrom }
      : {}),
    ...(typeof value.lastValidatedAt === 'string'
      ? { lastValidatedAt: value.lastValidatedAt }
      : {}),
    ...(typeof value.validated === 'boolean'
      ? { validated: value.validated }
      : {}),
    ...(typeof value.lastError === 'string'
      ? { lastError: value.lastError }
      : {}),
    ...(typeof value.gatewayId === 'string'
      ? { gatewayId: value.gatewayId }
      : {}),
    ...(value.claimedFromLegacy === true ? { claimedFromLegacy: true } : {}),
  };
}

/**
 * The document, or null for anything else: whole or nothing. Main's ownerless
 * `version: 1` file is never a document, so it is never seeded.
 */
export function parseModelGatewayDocument(
  text: string,
): ModelGatewayDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 2 ||
    !isRecord(parsed.records) ||
    !optionalString(parsed.lastCredentialVersion)
  )
    return null;
  const records: Record<string, ModelGatewayRecord> = {};
  for (const [key, value] of Object.entries(parsed.records)) {
    const record = storedRecord(value);
    if (!record) return null;
    records[key] = record;
  }
  // Derived on read, so the next write keeps the mark even if it clears.
  const lastCredentialVersion = newestCredentialVersion([
    typeof parsed.lastCredentialVersion === 'string'
      ? parsed.lastCredentialVersion
      : undefined,
    ...Object.values(records).map((record) => record.updatedAt),
  ]);
  return {
    version: 2,
    records,
    ...(lastCredentialVersion === undefined ? {} : { lastCredentialVersion }),
  };
}

export function encodeModelGatewayDocument(
  document: ModelGatewayDocument,
): string {
  return JSON.stringify({
    version: 2,
    records: document.records,
    ...(document.lastCredentialVersion === undefined
      ? {}
      : { lastCredentialVersion: document.lastCredentialVersion }),
  });
}

/** The account fields that say which gateways an owner has. */
export interface ModelGatewayOwnerFields extends ModelGatewayAccountFields {
  readonly accountId: string | null;
  readonly capabilities: readonly string[];
  readonly personalOrganizationId: string | null;
  readonly organizations: ReturnType<
    typeof normalizeCanopyOrganizationSummaries
  >;
  readonly enforcedSettings: readonly CanopyOrgEnforcedSettings[];
}

/**
 * The owner fields of the daemon's Cloud account record, normalized from the
 * stored entry by the same protocol normalizers main's account store applies.
 */
export function modelGatewayOwnerFields(
  record: CloudAccountRecord,
): ModelGatewayOwnerFields {
  const { entry } = record;
  return {
    accountId: record.accountId,
    capabilities: Array.isArray(entry.capabilities)
      ? entry.capabilities.filter(
          (value): value is string => typeof value === 'string',
        )
      : [],
    personalOrganizationId: normalizePersonalOrganizationId(
      entry.personalOrganizationId,
    ),
    organizations: normalizeCanopyOrganizationSummaries(entry.organizations),
    enforcedSettings: record.enforcedSettings,
    ...modelGatewayAccountFields(entry),
  };
}

/**
 * Main's `accountModelGatewayBaseUrls`: the gateway URLs the account record
 * itself names, every organization `model-gateway` policy across all
 * memberships and the Personal gateway while it is on. Never the device's.
 */
export function accountModelGatewayBaseUrls(
  owner: ModelGatewayOwnerFields | null,
): string[] {
  if (owner === null) return [];
  const baseUrls: string[] = [];
  for (const settings of owner.enforcedSettings)
    for (const policy of settings.policies)
      if (policy.kind === 'model-gateway') baseUrls.push(policy.baseUrl);
  const personal = owner.personalModelGateway?.baseUrl;
  if (personal !== undefined) baseUrls.push(personal);
  for (const gateway of owner.personalModelGateways ?? [])
    baseUrls.push(gateway.baseUrl);
  return baseUrls;
}

/**
 * The device AI gateway applies while the account names no Personal
 * organization: signed out, a guest, or before the Personal id arrives.
 */
export function accountUsesDeviceModelGateway(
  owner: { readonly personalOrganizationId?: string | null } | null,
): boolean {
  return normalizeUuid(owner?.personalOrganizationId) === null;
}

/**
 * The fingerprint the account reports for a gateway's URL: the lowercase hex
 * SHA-256 of the normalized URL, or null for an unusable URL.
 */
export function gatewayUrlFingerprint(baseUrl: string): string | null {
  const normalized = normalizeModelGatewayBaseUrl(baseUrl);
  return normalized === null
    ? null
    : createHash('sha256').update(normalized).digest('hex');
}

function listsGateways(owner: ModelGatewayOwnerFields): boolean {
  return owner.capabilities.includes(AI_GATEWAY_LIST_CAPABILITY);
}

/**
 * The URL fingerprint `owner` reports for an organization's gateway: a
 * string, null when it reports no such gateway, or undefined when it cannot
 * say (an older server). Without `gatewayId` it is the default's.
 */
export function reportedGatewayFingerprint(
  owner: ModelGatewayOwnerFields,
  organizationId: string,
  gatewayId?: string,
): string | null | undefined {
  if (organizationId === normalizeUuid(owner.personalOrganizationId)) {
    const config = owner.personalModelGatewayConfig;
    if (!config) return undefined;
    if (gatewayId !== undefined) {
      if (!listsGateways(owner)) return undefined;
      if (!owner.personalModelGateways && owner.personalModelGateway)
        return undefined;
      const route = owner.personalModelGateways?.find(
        (candidate) => candidate.gatewayId === gatewayId,
      );
      return route ? gatewayUrlFingerprint(route.baseUrl) : null;
    }
    if (!config.baseUrl) return null;
    if (listsGateways(owner)) return undefined;
    return gatewayUrlFingerprint(config.baseUrl);
  }
  const configs = owner.organizationModelGatewayConfigs;
  if (!configs) return undefined;
  const config = configs.find(
    (candidate) => normalizeUuid(candidate.organizationId) === organizationId,
  );
  if (!config?.configured) return null;
  if (gatewayId === undefined) return config.baseUrlFingerprint ?? null;
  if (!config.gateways) return undefined;
  return (
    config.gateways.find((gateway) => gateway.gatewayId === gatewayId)
      ?.baseUrlFingerprint ?? null
  );
}

/**
 * A key's slot. The default gateway keeps the legacy `[account,
 * organization]` slot, which older builds read; every other gateway has
 * `[account, organization, 'gateway', gatewayId]` (CAN-10012).
 */
export function modelGatewayCredentialKey(
  accountId: string,
  organizationId: string,
  gatewayId?: string | null,
): string {
  return gatewayId
    ? JSON.stringify([accountId, organizationId, 'gateway', gatewayId])
    : JSON.stringify([accountId, organizationId]);
}

/** A key staged for a new endpoint until the hosted config saves it. */
function stagedCredentialKey(
  accountId: string,
  organizationId: string,
  gatewayId: string | null,
  endpoint: string | null,
): string {
  return gatewayId
    ? JSON.stringify([
        accountId,
        organizationId,
        'gateway',
        gatewayId,
        endpoint,
      ])
    : JSON.stringify([accountId, organizationId, endpoint]);
}

function isGatewaySlot(
  key: string,
  accountId: string,
  organizationId: string,
  gatewayId: string,
): boolean {
  const prefix = JSON.stringify([
    accountId,
    organizationId,
    'gateway',
    gatewayId,
  ]).slice(0, -1);
  return key === `${prefix}]` || key.startsWith(`${prefix},`);
}

function parsedKey(key: string): unknown {
  try {
    return JSON.parse(key);
  } catch {
    return null;
  }
}

function isLegacySlot(
  key: string,
  accountId: string,
  organizationId: string,
): boolean {
  const parsed = parsedKey(key);
  return (
    Array.isArray(parsed) &&
    parsed[0] === accountId &&
    parsed[1] === organizationId &&
    (parsed.length === 2 || (parsed.length === 3 && parsed[2] !== 'gateway'))
  );
}

/**
 * The gateway a stored record's key belongs to, as a lease names it: its own
 * gateway slot's id, else the id the record carries, else null (a key an
 * earlier build saved into the legacy slot).
 */
export function modelGatewayRecordGatewayId(
  key: string,
  record: ModelGatewayRecord,
): string | null {
  const parsed = parsedKey(key);
  if (
    Array.isArray(parsed) &&
    parsed[2] === 'gateway' &&
    typeof parsed[3] === 'string'
  )
    return parsed[3];
  return record.gatewayId ?? null;
}

interface OwnerGatewayPolicy {
  readonly gatewayId?: string;
  readonly baseUrl: string;
  readonly gatewayKind?: AiGatewayKind;
}

function ownerGatewayPolicies(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
): readonly OwnerGatewayPolicy[] {
  if (!owner) return [];
  if (owner.personalOrganizationId === organizationId) {
    if (owner.personalModelGateways?.length) return owner.personalModelGateways;
    return owner.personalModelGateway ? [owner.personalModelGateway] : [];
  }
  return owner.enforcedSettings
    .filter((org) => org.organizationId === organizationId)
    .flatMap((org) =>
      org.policies.flatMap((policy) =>
        policy.kind === 'model-gateway' ? [policy] : [],
      ),
    );
}

/** The owner's default gateway id, when the account names it. */
export function defaultModelGatewayId(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
): string | undefined {
  const config = owner?.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  return (
    config?.gateways?.[0]?.gatewayId ??
    ownerGatewayPolicies(owner, organizationId)[0]?.gatewayId
  );
}

function defaultModelGatewayFingerprint(
  owner: ModelGatewayOwnerFields,
  organizationId: string,
): string | undefined {
  const config = owner.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  const listed = config?.gateways?.[0]?.baseUrlFingerprint;
  if (listed) return listed;
  const policy = ownerGatewayPolicies(owner, organizationId)[0];
  return policy
    ? (gatewayUrlFingerprint(policy.baseUrl) ?? undefined)
    : undefined;
}

/** The URL the account routes a gateway at, the default's when unnamed. */
export function configuredModelGatewayBaseUrl(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
  gatewayId?: string,
): string | undefined {
  const policies = ownerGatewayPolicies(owner, organizationId);
  return (
    gatewayId === undefined
      ? policies[0]
      : policies.find((policy) => policy.gatewayId === gatewayId)
  )?.baseUrl;
}

/**
 * The preset a configured gateway names, for its key probe: main's
 * `currentModelGatewayKind`, only while `baseUrl` is the URL the account
 * routes that gateway at.
 */
export function configuredModelGatewayKind(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): AiGatewayKind | undefined {
  const policies = ownerGatewayPolicies(owner, organizationId);
  const route =
    gatewayId === undefined
      ? policies[0]
      : policies.find((policy) => policy.gatewayId === gatewayId);
  return route &&
    normalizeModelGatewayBaseUrl(route.baseUrl) ===
      normalizeModelGatewayBaseUrl(baseUrl)
    ? route.gatewayKind
    : undefined;
}

/**
 * Where a gateway's key lives. `legacy` is true for the default (or an
 * unnamed gateway), whose key is the legacy slot's.
 */
export interface ModelGatewayCredentialSlot {
  readonly accountId: string;
  readonly key: string;
  readonly legacy: boolean;
  readonly gatewayId: string | undefined;
}

function credentialSlot(
  owner: ModelGatewayOwnerFields | null,
  accountId: string,
  organizationId: string,
  gatewayId: string | undefined,
): ModelGatewayCredentialSlot {
  const defaultId = defaultModelGatewayId(owner, organizationId);
  const legacy = gatewayId === undefined || gatewayId === defaultId;
  const id = gatewayId ?? defaultId;
  return {
    accountId,
    key: modelGatewayCredentialKey(
      accountId,
      organizationId,
      legacy ? null : id,
    ),
    legacy,
    gatewayId: id,
  };
}

function recordBelongsToSlot(
  key: string,
  record: ModelGatewayRecord,
  organizationId: string,
  slot: Pick<ModelGatewayCredentialSlot, 'accountId' | 'legacy' | 'gatewayId'>,
): boolean {
  if (
    record.accountId !== slot.accountId ||
    record.organizationId !== organizationId
  )
    return false;
  // The gateway's own slot key names it, so the record belongs whatever
  // `gatewayId` it carries, as in main's `recordBelongsToSlot` (parity).
  if (
    slot.gatewayId &&
    isGatewaySlot(key, slot.accountId, organizationId, slot.gatewayId)
  )
    return true;
  if (!isLegacySlot(key, slot.accountId, organizationId)) return false;
  return record.gatewayId === undefined
    ? slot.legacy
    : record.gatewayId === slot.gatewayId;
}

/**
 * The account that may hold a key for this organization's gateway, and the
 * slot it lives in; null when the account may not. A URL is checked against
 * the named gateway's own policy, never another's at the same URL.
 */
export function resolveModelGatewayCredentialOwner(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): ModelGatewayCredentialSlot | null {
  const accountId = owner?.accountId?.trim();
  const setupOrganization = owner?.organizations.find(
    (org) => org.id === organizationId,
  );
  const setupAuthorized =
    owner?.personalOrganizationId === organizationId ||
    setupOrganization?.role === 'OWNER' ||
    setupOrganization?.role === 'ADMIN';
  const organizationIsCurrent =
    setupAuthorized ||
    ownerGatewayPolicies(owner, organizationId).some(
      (policy, position) =>
        (gatewayId === undefined
          ? position === 0
          : policy.gatewayId === gatewayId) &&
        (baseUrl === undefined ||
          normalizeModelGatewayBaseUrl(policy.baseUrl) ===
            normalizeModelGatewayBaseUrl(baseUrl)),
    );
  return accountId && organizationIsCurrent
    ? credentialSlot(owner, accountId, organizationId, gatewayId)
    : null;
}

const byNewest = (
  left: ModelGatewayRecord,
  right: ModelGatewayRecord,
): number => Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

/**
 * The newest of a gateway's stored keys for `endpoint`, or with no endpoint
 * known, the key in its active slot; with its document key.
 */
export function pickModelGatewayRecord(
  document: ModelGatewayDocument,
  organizationId: string,
  slot: ModelGatewayCredentialSlot,
  endpoint: string | null,
): { readonly key: string; readonly record: ModelGatewayRecord } | undefined {
  const { records } = document;
  const owned = Object.entries(records).filter(([key, record]) =>
    recordBelongsToSlot(key, record, organizationId, slot),
  );
  if (endpoint === null) {
    const own = slot.gatewayId
      ? modelGatewayCredentialKey(
          slot.accountId,
          organizationId,
          slot.gatewayId,
        )
      : undefined;
    const legacy = modelGatewayCredentialKey(slot.accountId, organizationId);
    for (const key of [own, legacy]) {
      const record = key === undefined ? undefined : records[key];
      if (record && owned.some(([, candidate]) => candidate === record))
        return { key: key ?? legacy, record };
    }
    return undefined;
  }
  const [newest] = owned
    .filter(
      ([, record]) =>
        normalizeModelGatewayBaseUrl(record.baseUrlAtSave) === endpoint,
    )
    .sort(([, left], [, right]) => byNewest(left, right));
  return newest ? { key: newest[0], record: newest[1] } : undefined;
}

function moveForeignLegacyRecords(
  document: ModelGatewayDocument,
  organizationId: string,
  slot: Pick<ModelGatewayCredentialSlot, 'accountId' | 'gatewayId'>,
): boolean {
  let moved = false;
  for (const [key, record] of Object.entries(document.records)) {
    if (
      record.accountId !== slot.accountId ||
      record.organizationId !== organizationId ||
      record.gatewayId === undefined ||
      record.gatewayId === slot.gatewayId ||
      !isLegacySlot(key, slot.accountId, organizationId)
    )
      continue;
    const own = modelGatewayCredentialKey(
      slot.accountId,
      organizationId,
      record.gatewayId,
    );
    const current = document.records[own];
    if (
      !current ||
      Date.parse(current.updatedAt) < Date.parse(record.updatedAt)
    )
      document.records[own] = record;
    delete document.records[key];
    moved = true;
  }
  return moved;
}

/** Thrown for a key saved for a URL that isn't a usable gateway endpoint. */
export class ModelGatewayEndpointError extends Error {
  constructor() {
    super('Invalid gateway endpoint');
    this.name = 'ModelGatewayEndpointError';
  }
}

/**
 * Save (or, with a blank key, clear) the slot's key: main's
 * `saveModelGatewayCredential` mutation. A different endpoint than the active
 * slot's is staged beside it; `updatedAt` strictly increases over every
 * version the document has held, cleared keys' included.
 */
export function applyModelGatewaySave(
  document: ModelGatewayDocument,
  slot: ModelGatewayCredentialSlot,
  input: {
    readonly organizationId: string;
    readonly apiKey: string;
    readonly baseUrlAtSave: string;
    readonly lastValidatedAt?: string;
    readonly validated?: boolean;
    readonly lastError?: string;
  },
  now: Date,
): 'saved' | 'cleared' {
  const { organizationId } = input;
  const apiKey = input.apiKey.trim();
  const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrlAtSave);
  if (apiKey && !baseUrl) throw new ModelGatewayEndpointError();
  const owned = Object.entries(document.records).filter(([key, record]) =>
    recordBelongsToSlot(key, record, organizationId, slot),
  );
  if (!apiKey) {
    // Clearing one gateway's key leaves the owner's other gateways'.
    owned.forEach(([key]) => delete document.records[key]);
    return 'cleared';
  }
  if (slot.legacy) moveForeignLegacyRecords(document, organizationId, slot);
  const stagedKey = stagedCredentialKey(
    slot.accountId,
    organizationId,
    slot.legacy ? null : (slot.gatewayId ?? null),
    baseUrl,
  );
  const existing = document.records[slot.key];
  const key =
    existing && normalizeModelGatewayBaseUrl(existing.baseUrlAtSave) !== baseUrl
      ? stagedKey
      : slot.key;
  const updatedAt = issueCredentialVersion(
    document,
    Object.values(document.records).map((record) => record.updatedAt),
    now,
  );
  const savedAt = slotSaveTime(owned, now);
  if (key === slot.key) delete document.records[stagedKey];
  const gatewayId = slot.gatewayId;
  if (slot.legacy && gatewayId)
    owned.forEach(([ownedKey]) => {
      if (isGatewaySlot(ownedKey, slot.accountId, organizationId, gatewayId))
        delete document.records[ownedKey];
    });
  if (!slot.legacy)
    owned.forEach(([ownedKey]) => {
      if (isLegacySlot(ownedKey, slot.accountId, organizationId))
        delete document.records[ownedKey];
    });
  document.records[key] = {
    accountId: slot.accountId,
    organizationId,
    apiKey,
    baseUrlAtSave: baseUrl ?? input.baseUrlAtSave,
    updatedAt,
    savedAt,
    ...(input.lastValidatedAt === undefined
      ? {}
      : { lastValidatedAt: input.lastValidatedAt }),
    ...(input.validated === undefined ? {} : { validated: input.validated }),
    ...(input.lastError === undefined ? {} : { lastError: input.lastError }),
    ...(gatewayId ? { gatewayId } : {}),
  };
  return 'saved';
}

/**
 * Delete stored keys after a gateway was removed: every key of the
 * organization, or with `gatewayId` only that gateway's (main's
 * `clearModelGatewayCredential` mutation). True when one was deleted.
 */
export function applyModelGatewayClear(
  document: ModelGatewayDocument,
  owner: ModelGatewayCredentialSlot,
  organizationId: string,
  gatewayId?: string,
): boolean {
  const slot = gatewayId
    ? {
        accountId: owner.accountId,
        legacy: owner.gatewayId === gatewayId,
        gatewayId,
      }
    : null;
  let deleted = false;
  for (const [key, record] of Object.entries(document.records))
    if (
      slot
        ? recordBelongsToSlot(key, record, organizationId, slot)
        : record.accountId === owner.accountId &&
          record.organizationId === organizationId
    ) {
      delete document.records[key];
      deleted = true;
    }
  return deleted;
}

/**
 * Delete the account's keys saved for the URL with `baseUrlFingerprint` once
 * the gateway moved off it (main's `clearModelGatewayCredentialsForEndpoint`
 * mutation, run against the account read under the queue). The newest
 * remaining key takes over an emptied active slot.
 */
export function applyModelGatewayClearForEndpoint(
  document: ModelGatewayDocument,
  owner: ModelGatewayOwnerFields | null,
  input: {
    readonly accountId: string;
    readonly organizationId: string;
    readonly baseUrlFingerprint: string;
    readonly gatewayId?: string;
    readonly wasDefault?: boolean;
  },
): boolean {
  const slot = input.gatewayId
    ? {
        accountId: input.accountId,
        key: modelGatewayCredentialKey(
          input.accountId,
          input.organizationId,
          input.gatewayId,
        ),
        legacy: input.wasDefault === true,
        gatewayId: input.gatewayId,
      }
    : null;
  if (!owner || owner.accountId?.trim() !== input.accountId) return false;
  // The gateway may have come back to this URL, or the account may no
  // longer say where it is: either keeps the key.
  const reported = reportedGatewayFingerprint(
    owner,
    input.organizationId,
    input.gatewayId,
  );
  if (reported === undefined || reported === input.baseUrlFingerprint)
    return false;
  const isCurrentDefault =
    slot !== null &&
    slot.gatewayId === defaultModelGatewayId(owner, input.organizationId);
  const activeKey =
    slot && !isCurrentDefault
      ? slot.key
      : modelGatewayCredentialKey(input.accountId, input.organizationId);
  const owned = Object.entries(document.records).filter(([key, record]) =>
    slot
      ? recordBelongsToSlot(key, record, input.organizationId, slot)
      : record.accountId === input.accountId &&
        record.organizationId === input.organizationId,
  );
  let deleted = false;
  owned.forEach(([key, record]) => {
    if (
      gatewayUrlFingerprint(record.baseUrlAtSave) === input.baseUrlFingerprint
    ) {
      delete document.records[key];
      deleted = true;
    }
  });
  if (!deleted || document.records[activeKey]) return deleted;
  const [newestKey, newest] =
    owned
      .filter(
        ([key]) =>
          document.records[key] !== undefined &&
          (slot === null ||
            isCurrentDefault ||
            isGatewaySlot(
              key,
              input.accountId,
              input.organizationId,
              slot.gatewayId,
            )),
      )
      .sort(([, left], [, right]) => byNewest(left, right))[0] ?? [];
  if (newestKey === undefined || newest === undefined) return deleted;
  delete document.records[newestKey];
  document.records[activeKey] = newest;
  return deleted;
}

/** Every gateway this account holds a key for under `organizationId`, by id. */
export function listModelGatewayIds(
  document: ModelGatewayDocument,
  accountId: string,
  organizationId: string,
): string[] {
  const ids = new Set<string>();
  for (const [key, record] of Object.entries(document.records)) {
    if (
      record.accountId !== accountId ||
      record.organizationId !== organizationId
    )
      continue;
    const parsed = parsedKey(key);
    if (
      Array.isArray(parsed) &&
      parsed[2] === 'gateway' &&
      typeof parsed[3] === 'string'
    )
      ids.add(parsed[3]);
    else if (
      record.gatewayId !== undefined &&
      isLegacySlot(key, accountId, organizationId)
    )
      ids.add(record.gatewayId);
  }
  return [...ids];
}

/**
 * Delete every key this account holds for a gateway its owner removed (main's
 * `clearModelGatewayCredentialsForRemovedGateway` mutation); a gateway the
 * account still routes or names as the default keeps its keys.
 */
export function applyModelGatewayClearForRemovedGateway(
  document: ModelGatewayDocument,
  owner: ModelGatewayOwnerFields | null,
  input: {
    readonly accountId: string;
    readonly organizationId: string;
    readonly gatewayId: string;
  },
): boolean {
  if (!owner || owner.accountId?.trim() !== input.accountId) return false;
  if (
    defaultModelGatewayId(owner, input.organizationId) === input.gatewayId ||
    ownerGatewayPolicies(owner, input.organizationId).some(
      (policy) => policy.gatewayId === input.gatewayId,
    )
  )
    return false;
  const slot = {
    accountId: input.accountId,
    legacy: false,
    gatewayId: input.gatewayId,
  };
  let deleted = false;
  for (const [key, record] of Object.entries(document.records)) {
    if (!recordBelongsToSlot(key, record, input.organizationId, slot)) continue;
    delete document.records[key];
    deleted = true;
  }
  return deleted;
}

/** An owner's default gateway, as a claim names it (CAN-10598 G-2c). */
export interface ModelGatewayClaimDefault {
  readonly organizationId: string;
  readonly gatewayId: string;
  readonly baseUrlFingerprint: string;
}

/**
 * Name the default gateway on keys earlier builds saved into the legacy slot,
 * and move a default's key from its own slot into the legacy slot (main's
 * `claimLegacyModelGatewayCredentials` mutation). True when it changed.
 * `named` replaces the defaults `owner` reports, as main's claim of an
 * earlier account snapshot names that snapshot's, for the organizations
 * `owner` holds only.
 */
export function applyModelGatewayClaimLegacy(
  document: ModelGatewayDocument,
  owner: ModelGatewayOwnerFields | null,
  named?: readonly ModelGatewayClaimDefault[],
): boolean {
  const accountId = owner?.accountId?.trim();
  if (!owner || !accountId) return false;
  const defaults = new Map<
    string,
    { gatewayId: string; fingerprint: string }
  >();
  const organizationIds = new Set<string>([
    ...(owner.personalOrganizationId ? [owner.personalOrganizationId] : []),
    ...(owner.organizationModelGatewayConfigs ?? []).map(
      (config) => config.organizationId,
    ),
    ...owner.enforcedSettings.map((org) => org.organizationId),
  ]);
  if (named) {
    // Only an organization this account's record holds: a caller's snapshot
    // names the gateway, never which organizations the claim may touch.
    for (const { organizationId, gatewayId, baseUrlFingerprint } of named)
      if (organizationIds.has(organizationId))
        defaults.set(organizationId, {
          gatewayId,
          fingerprint: baseUrlFingerprint,
        });
  } else {
    for (const organizationId of organizationIds) {
      const gatewayId = defaultModelGatewayId(owner, organizationId);
      const fingerprint = defaultModelGatewayFingerprint(owner, organizationId);
      if (gatewayId && fingerprint)
        defaults.set(organizationId, { gatewayId, fingerprint });
    }
  }
  if (defaults.size === 0) return false;
  let changed = false;
  for (const [key, record] of Object.entries(document.records)) {
    const named = defaults.get(record.organizationId);
    if (
      named === undefined ||
      record.accountId !== accountId ||
      record.gatewayId !== undefined ||
      !isLegacySlot(key, accountId, record.organizationId) ||
      gatewayUrlFingerprint(record.baseUrlAtSave) !== named.fingerprint
    )
      continue;
    record.gatewayId = named.gatewayId;
    record.claimedFromLegacy = true;
    changed = true;
  }
  for (const [organizationId, named] of defaults) {
    const legacyKey = modelGatewayCredentialKey(accountId, organizationId);
    const ownKey = modelGatewayCredentialKey(
      accountId,
      organizationId,
      named.gatewayId,
    );
    const own = document.records[ownKey];
    if (!own) continue;
    if (
      moveForeignLegacyRecords(document, organizationId, {
        accountId,
        gatewayId: named.gatewayId,
      })
    )
      changed = true;
    if (document.records[legacyKey]) continue;
    delete document.records[ownKey];
    document.records[legacyKey] = { ...own, gatewayId: named.gatewayId };
    changed = true;
  }
  return changed;
}

/** A device key as adopt moves it: no account, the device record's fields. */
export interface AdoptedDeviceKey {
  readonly apiKey: string;
  readonly updatedAt: string;
  readonly savedAt?: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
}

/**
 * The most recently saved key a slot holds saved at exactly `baseUrl` (the
 * URL adoption saves its copy at), if any, by its slot's own save order. A
 * key saved at another URL is another endpoint, which the account lease's
 * identity (stored === endpoint) never serves at `baseUrl`: counting it
 * would report the device key covered, and clear it, with no key served
 * there (CAN-10670).
 */
export function heldModelGatewayKey(
  document: ModelGatewayDocument,
  slot: ModelGatewayCredentialSlot,
  organizationId: string,
  baseUrl: string,
): { readonly key: string; readonly record: ModelGatewayRecord } | undefined {
  const [held] = Object.entries(document.records)
    .filter(
      ([key, record]) =>
        recordBelongsToSlot(key, record, organizationId, slot) &&
        record.baseUrlAtSave === baseUrl,
    )
    .sort(([, a], [, b]) => modelGatewaySavedAt(b) - modelGatewaySavedAt(a));
  return held && { key: held[0], record: held[1] };
}

/**
 * Whether the account's key was saved no earlier than the device key: main's
 * comparison, on each side's save time (`savedAt`), never a credential
 * version, which another slot's save or a cleared key's mark can move.
 */
function modelGatewayKeyCovers(
  held: ModelGatewayRecord,
  local: AdoptedDeviceKey,
): boolean {
  return modelGatewaySavedAt(held) >= deviceKeySavedAt(local);
}

/** The device key's save time, by the same rule as an account key's. */
function deviceKeySavedAt(local: AdoptedDeviceKey): number {
  return Date.parse(local.savedAt ?? local.updatedAt);
}

/**
 * How adoption finds the slot against the device key: `copied` when the slot
 * holds this very key's copy (a retry); `adopt` for a device key saved after
 * the one the slot's copy came from, by the device's own versions, which only
 * grow whatever the clock did. Otherwise main's comparison: `exists` when the
 * slot's key was saved no earlier, else `adopt`.
 */
function modelGatewayAdoption(
  held: ModelGatewayRecord | undefined,
  local: AdoptedDeviceKey,
): 'adopt' | 'exists' | 'copied' {
  if (!held) return 'adopt';
  const copiedFrom = held.adoptedFrom;
  if (copiedFrom === local.updatedAt && held.apiKey === local.apiKey)
    return 'copied';
  // A version that never parsed (main's file accepts any string) orders
  // nothing, and neither does a device reset below the copy's source.
  if (Date.parse(local.updatedAt) > Date.parse(copiedFrom ?? ''))
    return 'adopt';
  return modelGatewayKeyCovers(held, local) ? 'exists' : 'adopt';
}

/**
 * Move the device gateway's key for `baseUrl` into the account's slot for its
 * Personal organization's default gateway (main's
 * `adoptLocalModelGatewayCredential` mutation): the more recently saved of
 * the device key and one the account already holds for that endpoint wins,
 * and a copy names the device key it came from: `copied` when the slot holds
 * this very key's copy. Only `adopted` writes.
 */
export function applyModelGatewayAdopt(
  document: ModelGatewayDocument,
  slot: ModelGatewayCredentialSlot,
  input: {
    readonly organizationId: string;
    readonly baseUrl: string;
    readonly local: AdoptedDeviceKey;
  },
  now: Date,
): 'adopted' | 'exists' | 'copied' {
  const { organizationId, baseUrl, local } = input;
  const held = heldModelGatewayKey(document, slot, organizationId, baseUrl);
  const adoption = modelGatewayAdoption(held?.record, local);
  if (adoption !== 'adopt') return adoption;
  // A new version, so a late 401 for a replaced or cleared key never matches
  // this one; saved no earlier than the device key, as main's comparison
  // expects of a key the account holds.
  const updatedAt = issueCredentialVersion(
    document,
    Object.values(document.records).map((record) => record.updatedAt),
    now,
  );
  const savedAt = new Date(
    Math.max(now.getTime(), deviceKeySavedAt(local) || 0),
  ).toISOString();
  moveForeignLegacyRecords(document, organizationId, slot);
  const key =
    held?.key ??
    (document.records[slot.key]
      ? stagedCredentialKey(slot.accountId, organizationId, null, baseUrl)
      : slot.key);
  document.records[key] = {
    accountId: slot.accountId,
    organizationId,
    apiKey: local.apiKey,
    baseUrlAtSave: baseUrl,
    updatedAt,
    savedAt,
    adoptedFrom: local.updatedAt,
    ...(local.lastValidatedAt
      ? { lastValidatedAt: local.lastValidatedAt }
      : {}),
    ...(local.validated === undefined ? {} : { validated: local.validated }),
    ...(local.lastError ? { lastError: local.lastError } : {}),
    ...(slot.gatewayId ? { gatewayId: slot.gatewayId } : {}),
  };
  return 'adopted';
}

/** The exact key a rejection names (CAN-10597 G-1). */
export interface ModelGatewayRejectionIdentity {
  readonly accountId: string;
  readonly organizationId: string;
  /** As the lease named it; null for a key no gateway id names. */
  readonly gatewayId: string | null;
  /** The normalized endpoint the key was saved for. */
  readonly endpoint: string;
  /** The key's `updatedAt` the lease handed out. */
  readonly credentialVersion: string;
}

/** The text a recorded 401 leaves, as main records it. */
export const MODEL_GATEWAY_REJECTION_ERROR = 'Gateway returned HTTP 401.';

/**
 * Record a gateway 401 against the one record of this exact identity: a key
 * saved since (another `updatedAt`), another endpoint or another gateway's
 * key at the same URL is never touched. True when one was marked.
 *
 * A lease names a legacy-slot key saved without a gateway with a null one;
 * the one-time legacy claim names the gateway on that record without
 * changing its key or version, so that null identity still matches it.
 */
export function applyModelGatewayRejection(
  records: Record<string, ModelGatewayRecord>,
  identity: ModelGatewayRejectionIdentity,
  now: Date,
): boolean {
  for (const [key, record] of Object.entries(records)) {
    const gatewayId = modelGatewayRecordGatewayId(key, record);
    if (
      record.accountId !== identity.accountId ||
      record.organizationId !== identity.organizationId ||
      record.updatedAt !== identity.credentialVersion ||
      normalizeModelGatewayBaseUrl(record.baseUrlAtSave) !==
        identity.endpoint ||
      (gatewayId !== identity.gatewayId &&
        !(identity.gatewayId === null && record.claimedFromLegacy === true))
    )
      continue;
    record.lastError = MODEL_GATEWAY_REJECTION_ERROR;
    record.validated = false;
    record.lastValidatedAt = now.toISOString();
    return true;
  }
  return false;
}
