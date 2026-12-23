import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomically } from './atomic-file';
import { readCanopyCloudAccountWithStatus } from './canopy-cloud-account-store';
import {
  getInternalLegacySharedModelGatewayCredentialStorePath,
  getLegacyModelGatewayCredentialStorePath,
  getModelGatewayCredentialStorePath,
} from './paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  type SecretStoragePolicy,
} from './secure-storage-policy';
import { migrateSecureStorageFile } from './secure-storage-migration';
import { accountUsesDeviceModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  gatewayUrlFingerprint,
  reportedGatewayFingerprint,
} from './model-gateway-stale-key-cleanup';
import {
  clearLocalModelGatewayCredentials,
  isLocalModelGatewayOrganizationId,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  loadLocalModelGatewayCredential,
  markLocalModelGatewayCredentialRejected,
  readLocalModelGatewayCredentialCiphertext,
  saveLocalModelGatewayCredential,
} from './local-model-gateway-store';

interface StoredGatewayCredentialRecord {
  accountId: string;
  organizationId: string;
  encryptedApiKeyBase64: string;
  baseUrlAtSave: string;
  updatedAt: string;
  lastValidatedAt?: string;
  /** A successful validation, independent of routing rejection state. */
  validated?: boolean;
  lastError?: string;
  /**
   * The gateway in the owner's list this key was saved for (CAN-10012).
   * Gateway slots name it in their key; the legacy slot, which belongs to
   * the default, records it here, so a key saved while a gateway was the
   * default stays that gateway's after another becomes the default. Absent
   * on keys saved by earlier builds, which belong to the default.
   */
  gatewayId?: string;
}

interface StoredGatewayCredentialFile {
  /** Read-only projection; preserve these bytes before an authorized replacement. */
  ownerlessLegacy?: Buffer;
  version: 2;
  records: Record<string, StoredGatewayCredentialRecord>;
}

export interface ModelGatewayCredentialRecord {
  organizationId: string;
  apiKey: string;
  baseUrlAtSave: string;
  updatedAt: string;
  lastValidatedAt?: string;
  /** A successful validation, independent of routing rejection state. */
  validated?: boolean;
  lastError?: string;
  /** The gateway the key was saved for, when known. */
  gatewayId?: string;
}

export class GatewayCredentialStorageUnavailableError extends Error {
  constructor(readonly secureStorageFailure?: SecureStorageFailure) {
    super('Secure storage unavailable');
    this.name = 'GatewayCredentialStorageUnavailableError';
  }
}

/**
 * The account's gateway policy covers no key for this organization and URL.
 * It keeps `name === 'Error'`: the legacy rejection text is `String(error)`.
 */
export class GatewayCredentialAuthorizationUnavailableError extends Error {
  constructor() {
    super('AI gateway authorization is unavailable');
  }
}

/**
 * A save the account's gateway policy, or the device gateway rule, refuses.
 * It keeps `name === 'Error'`, as above.
 */
export class GatewayCredentialOutsideAccountPolicyError extends Error {
  constructor() {
    super(
      'Cannot save a model gateway credential outside the current account policy.',
    );
  }
}

/**
 * The account, or its gateway authorization, changed while a save waited.
 * It keeps `name === 'Error'` and each fence's own message.
 */
export class GatewayCredentialAccountChangedError extends Error {
  constructor(
    message:
      | 'Gateway account changed'
      | 'Gateway account or authorization changed',
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function availableStorage(): SecretStoragePolicy {
  const policy = getSecretStoragePolicy();
  const run = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      const failure = getSecureStorageFailure(error);
      if (failure) throw new GatewayCredentialStorageUnavailableError(failure);
      throw error;
    }
  };
  return {
    ...policy,
    assertCanWrite: () => run(() => policy.assertCanWrite()),
    encrypt: (text) => run(() => policy.encrypt(text)),
    decrypt: (ciphertext) => run(() => policy.decrypt(ciphertext)),
  };
}

function isStoredRecord(
  value: unknown,
): value is StoredGatewayCredentialRecord {
  return (
    isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.organizationId === 'string' &&
    typeof value.encryptedApiKeyBase64 === 'string' &&
    typeof value.baseUrlAtSave === 'string' &&
    typeof value.updatedAt === 'string' &&
    (value.lastValidatedAt === undefined ||
      typeof value.lastValidatedAt === 'string') &&
    (value.validated === undefined || typeof value.validated === 'boolean') &&
    (value.lastError === undefined || typeof value.lastError === 'string') &&
    (value.gatewayId === undefined || typeof value.gatewayId === 'string')
  );
}

function parseFile(raw: Buffer): StoredGatewayCredentialFile {
  const parsed: unknown = JSON.parse(raw.toString('utf8'));
  // Ownerless data stays isolated. Retain the complete original bytes so an
  // explicit authorized mutation can back it up before starting a v2 store.
  if (isRecord(parsed) && parsed.version === 1) {
    return { version: 2, records: {}, ownerlessLegacy: raw };
  }
  if (!isRecord(parsed) || parsed.version !== 2 || !isRecord(parsed.records)) {
    throw new Error('Invalid model gateway credential store');
  }
  const records: Record<string, StoredGatewayCredentialRecord> = {};
  for (const [key, value] of Object.entries(parsed.records)) {
    if (!isStoredRecord(value)) {
      throw new Error('Invalid model gateway credential record');
    }
    records[key] = value;
  }
  return { version: 2, records };
}

function decrypt(
  storage: SecretStoragePolicy,
  record: StoredGatewayCredentialRecord,
): ModelGatewayCredentialRecord {
  return {
    organizationId: record.organizationId,
    apiKey: storage.decrypt(
      Buffer.from(record.encryptedApiKeyBase64, 'base64'),
    ),
    baseUrlAtSave: record.baseUrlAtSave,
    updatedAt: record.updatedAt,
    lastValidatedAt: record.lastValidatedAt,
    validated: record.validated,
    lastError: record.lastError,
    ...(record.gatewayId ? { gatewayId: record.gatewayId } : {}),
  };
}

function validateFile(
  storage: SecretStoragePolicy,
  file: StoredGatewayCredentialFile,
): StoredGatewayCredentialFile {
  Object.values(file.records).forEach((record) => decrypt(storage, record));
  return file;
}

function reencryptFile(
  storage: SecretStoragePolicy,
  file: StoredGatewayCredentialFile,
): string {
  if (file.ownerlessLegacy)
    throw new Error('Ownerless model gateway credential store');
  const records = Object.fromEntries(
    Object.entries(file.records).map(([key, record]) => {
      const clear = decrypt(storage, record);
      return [
        key,
        {
          ...record,
          encryptedApiKeyBase64: storage
            .encrypt(clear.apiKey)
            .toString('base64'),
        },
      ];
    }),
  );
  return JSON.stringify({ version: 2, records }, null, 2);
}

async function readStore(): Promise<StoredGatewayCredentialFile> {
  const storage = availableStorage();
  const currentPath = getModelGatewayCredentialStorePath();
  const migration = await migrateSecureStorageFile<StoredGatewayCredentialFile>(
    {
      currentPath,
      legacyPath: getInternalLegacySharedModelGatewayCredentialStorePath(),
      decode: parseFile,
      decodeLegacy: (raw) => validateFile(storage, parseFile(raw)),
      encode: (file) => reencryptFile(storage, file),
      storeKind: 'model-gateway',
      beforeWrite: async () => {
        await mkdir(dirname(currentPath), { recursive: true, mode: 0o700 });
        storage.assertCanWrite();
      },
      writeOptions: { encoding: 'utf8', mode: 0o600 },
    },
  );
  if (
    migration.status === 'current' ||
    migration.status === 'migrated' ||
    migration.status === 'legacy-decoded-write-deferred'
  ) {
    return migration.value;
  }
  if (migration.status === 'unavailable') storage.assertCanRead();
  if (
    migration.status === 'current-error' ||
    migration.status === 'storage-error'
  ) {
    throw migration.error;
  }
  if (
    migration.status === 'foreign-legacy-skipped' &&
    migration.secureStorageFailure
  )
    return { version: 2, records: {} };
  if (migration.status !== 'absent')
    throw new Error('Model gateway credential store unavailable');
  try {
    return parseFile(
      await readFile(getLegacyModelGatewayCredentialStorePath()),
    );
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT')
      return { version: 2, records: {} };
    throw error;
  }
}

async function writeStore(
  file: StoredGatewayCredentialFile,
  requiresWrite = false,
): Promise<void> {
  const path = getModelGatewayCredentialStorePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (requiresWrite) availableStorage().assertCanWrite();
  await writeFileAtomically(path, JSON.stringify(file, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rm(getLegacyModelGatewayCredentialStorePath(), { force: true }).catch(
    () => undefined,
  );
}

let mutationQueue: Promise<void> = Promise.resolve();

/**
 * A key's slot. The default gateway keeps the legacy `[account,
 * organization]` slot, which older builds read; every other gateway of the
 * owner has `[account, organization, 'gateway', gatewayId]` (CAN-10012). The
 * file stays `version: 2`: older builds ignore slots they don't know.
 */
function credentialKey(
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

/** Whether a slot key is a gateway slot (active or staged) of `gatewayId`. */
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

/** Whether a slot key is the legacy slot or a legacy staged slot. */
function isLegacySlot(
  key: string,
  accountId: string,
  organizationId: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return false;
  }
  return (
    Array.isArray(parsed) &&
    parsed[0] === accountId &&
    parsed[1] === organizationId &&
    (parsed.length === 2 || (parsed.length === 3 && parsed[2] !== 'gateway'))
  );
}

type GatewayAccountEntry = NonNullable<
  Extract<
    Awaited<ReturnType<typeof readCanopyCloudAccountWithStatus>>,
    { status: 'ok' }
  >['entry']
>;

/** The account fields that say which gateways an owner has. */
export type GatewayOwnerFields = Pick<
  GatewayAccountEntry,
  | 'account'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'enforcedSettings'
  | 'organizationModelGatewayConfigs'
>;

interface OwnerGatewayPolicy {
  gatewayId?: string;
  baseUrl: string;
}

/** The owner's switched-on gateways the account routes, the default first. */
function ownerGatewayPolicies(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): OwnerGatewayPolicy[] {
  if (!entry) return [];
  if (entry.personalOrganizationId === organizationId) {
    if (entry.personalModelGateways?.length) return entry.personalModelGateways;
    return entry.personalModelGateway ? [entry.personalModelGateway] : [];
  }
  return (
    entry.enforcedSettings
      ?.filter((org) => org.organizationId === organizationId)
      .flatMap((org) =>
        org.policies.flatMap((policy) =>
          policy.kind === 'model-gateway' ? [policy] : [],
        ),
      ) ?? []
  );
}

/**
 * The owner's default gateway id, when the account names it: an
 * organization's list (switched off or not), else the first routed policy.
 */
export function defaultModelGatewayId(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): string | undefined {
  const config = entry?.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  return (
    config?.gateways?.[0]?.gatewayId ??
    ownerGatewayPolicies(entry, organizationId)[0]?.gatewayId
  );
}

/** The URL fingerprint of the owner's default gateway, when the account says. */
function defaultModelGatewayFingerprint(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): string | undefined {
  const config = entry?.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  const listed = config?.gateways?.[0]?.baseUrlFingerprint;
  if (listed) return listed;
  const policy = ownerGatewayPolicies(entry, organizationId)[0];
  return policy
    ? (gatewayUrlFingerprint(policy.baseUrl) ?? undefined)
    : undefined;
}

/**
 * Where a gateway's key lives. `legacy` is true for the default (or an
 * unnamed gateway), whose key is the legacy slot's; `gatewayId` is the
 * gateway's id when known, so the default's id tags the legacy record.
 */
interface CredentialSlot {
  accountId: string;
  key: string;
  legacy: boolean;
  gatewayId: string | undefined;
}

function credentialSlot(
  entry: GatewayOwnerFields | null,
  accountId: string,
  organizationId: string,
  gatewayId: string | undefined,
): CredentialSlot {
  const defaultId = defaultModelGatewayId(entry, organizationId);
  const legacy = gatewayId === undefined || gatewayId === defaultId;
  const id = gatewayId ?? defaultId;
  return {
    accountId,
    key: credentialKey(accountId, organizationId, legacy ? null : id),
    legacy,
    gatewayId: id,
  };
}

/**
 * Whether a stored record holds the key of `slot`'s gateway: its own gateway
 * slots, or the legacy slots when the record names that gateway, or names
 * none and the gateway is the default.
 */
function recordBelongsToSlot(
  key: string,
  record: StoredGatewayCredentialRecord,
  organizationId: string,
  slot: CredentialSlot,
): boolean {
  if (
    record.accountId !== slot.accountId ||
    record.organizationId !== organizationId
  )
    return false;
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

async function readGatewayAccount(): Promise<GatewayAccountEntry | null> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') {
    const failure =
      read.status === 'unavailable'
        ? read.secureStorageFailure
        : getSecureStorageFailure(read.error);
    if (failure) throw new GatewayCredentialStorageUnavailableError(failure);
    throw read.error;
  }
  return read.entry;
}

/**
 * The account that may hold a key for this organization's gateway, and the
 * slot it lives in. `gatewayId` names the gateway, since two can share a
 * URL; a URL is checked against that gateway's own policy, never another's.
 */
async function resolveCredentialOwner(
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): Promise<CredentialSlot | null> {
  const account = await readGatewayAccount();
  const accountId = account?.account?.id.trim();
  const setupOrganization = account?.organizations?.find(
    (org) => org.id === organizationId,
  );
  const setupAuthorized =
    account?.personalOrganizationId === organizationId ||
    setupOrganization?.role === 'OWNER' ||
    setupOrganization?.role === 'ADMIN';
  // Personal is always its owner's; a member needs the organization's policy
  // for this gateway at this URL.
  const organizationIsCurrent =
    setupAuthorized ||
    ownerGatewayPolicies(account, organizationId).some(
      (policy, position) =>
        (gatewayId === undefined
          ? position === 0
          : policy.gatewayId === gatewayId) &&
        (baseUrl === undefined ||
          normalizeModelGatewayBaseUrl(policy.baseUrl) ===
            normalizeModelGatewayBaseUrl(baseUrl)),
    );
  return accountId && organizationIsCurrent
    ? credentialSlot(account, accountId, organizationId, gatewayId)
    : null;
}

/**
 * Device gateway keys live in the device store. They are readable and
 * writable only while the account names no Personal organization, the same
 * rule that routes the device gateway; `refused` covers a signed-in account.
 */
async function deviceGatewayTarget(
  organizationId: string,
): Promise<'account' | 'device' | 'refused'> {
  let isDeviceGateway: boolean;
  try {
    isDeviceGateway = await isLocalModelGatewayOrganizationId(organizationId);
  } catch (error) {
    // An unreadable device store only matters while the device gateway is in
    // play; an account with a Personal organization keeps its hosted keys,
    // and the account owner check refuses an id it does not know.
    const read = await readCanopyCloudAccountWithStatus();
    if (read.status === 'ok' && !accountUsesDeviceModelGateway(read.entry))
      return 'account';
    throw new GatewayCredentialStorageUnavailableError(
      getSecureStorageFailure(error) ?? undefined,
    );
  }
  if (!isDeviceGateway) return 'account';
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') {
    const failure =
      read.status === 'unavailable'
        ? read.secureStorageFailure
        : getSecureStorageFailure(read.error);
    if (failure) throw new GatewayCredentialStorageUnavailableError(failure);
    return 'refused';
  }
  return accountUsesDeviceModelGateway(read.entry) ? 'device' : 'refused';
}

async function withDeviceStorage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const failure = getSecureStorageFailure(error);
    if (failure) throw new GatewayCredentialStorageUnavailableError(failure);
    throw error;
  }
}

/**
 * Run `mutation` on the store and write it back. A mutation that returns
 * `'unchanged'` changed nothing, so the store is left as it is.
 */
function queueMutation(
  mutation: (
    file: StoredGatewayCredentialFile,
  ) => void | 'unchanged' | Promise<void | 'unchanged'>,
  options: { requiresWrite?: boolean; replaceOwnerlessLegacy?: boolean } = {},
): Promise<void> {
  const { requiresWrite = false, replaceOwnerlessLegacy = false } = options;
  const next = mutationQueue.then(async () => {
    let file = await readStore();
    let replacedLegacy = false;
    if (file.ownerlessLegacy) {
      // Runtime rejection metadata cannot authorize recovery of ownerless data.
      if (!replaceOwnerlessLegacy) return;
      const path = getModelGatewayCredentialStorePath();
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      if (requiresWrite) availableStorage().assertCanWrite();
      // Publish a complete, private recovery copy before replacing any source.
      // A unique, exclusive destination never overwrites an earlier backup;
      // durability failures propagate and all backups remain for recovery.
      await writeFileAtomically(
        `${path}.v1-backup-${randomUUID()}`,
        file.ownerlessLegacy,
        { mode: 0o600, overwrite: false, durable: true },
      );
      file = { version: 2, records: {} };
      replacedLegacy = true;
    }
    const outcome = await mutation(file);
    if (outcome === 'unchanged' && !replacedLegacy) return;
    await writeStore(file, requiresWrite);
  });
  mutationQueue = next.catch(() => undefined);
  return next;
}

/**
 * The newest of a gateway's stored keys for `endpoint`, or with no endpoint
 * known, the key in its active slot.
 */
function pickGatewayRecord(
  records: Record<string, StoredGatewayCredentialRecord>,
  organizationId: string,
  slot: CredentialSlot,
  endpoint: string | null,
): StoredGatewayCredentialRecord | undefined {
  const owned = Object.entries(records).filter(([key, record]) =>
    recordBelongsToSlot(key, record, organizationId, slot),
  );
  if (endpoint === null) {
    // The gateway's own active slot first, then the legacy one it owns.
    const own = slot.gatewayId
      ? records[credentialKey(slot.accountId, organizationId, slot.gatewayId)]
      : undefined;
    const legacy = records[credentialKey(slot.accountId, organizationId)];
    return [own, legacy].find(
      (record) =>
        record !== undefined &&
        owned.some(([, candidate]) => candidate === record),
    );
  }
  // A legacy client can repair the active slot after this client staged a
  // key, so the newest matching record wins rather than a fixed slot.
  return owned
    .map(([, record]) => record)
    .filter(
      (record) =>
        normalizeModelGatewayBaseUrl(record.baseUrlAtSave) === endpoint,
    )
    .sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    )[0];
}

export async function loadModelGatewayCredential(
  organizationId: string,
  expectedBaseUrl?: string,
  gatewayId?: string,
): Promise<ModelGatewayCredentialRecord | null> {
  const target = await deviceGatewayTarget(organizationId);
  if (target === 'refused') return null;
  if (target === 'device')
    return withDeviceStorage(() =>
      loadLocalModelGatewayCredential(expectedBaseUrl),
    );
  const storage = availableStorage();
  const owner = await resolveCredentialOwner(
    organizationId,
    expectedBaseUrl,
    gatewayId,
  );
  if (!owner) return null;
  const account = await readCanopyCloudAccountWithStatus();
  const entry = account.status === 'ok' ? account.entry : null;
  const policies = ownerGatewayPolicies(entry, organizationId);
  const configuredBaseUrl = (
    gatewayId === undefined
      ? policies[0]
      : policies.find((policy) => policy.gatewayId === gatewayId)
  )?.baseUrl;
  const endpoint = normalizeModelGatewayBaseUrl(
    expectedBaseUrl ?? configuredBaseUrl,
  );
  const stored = pickGatewayRecord(
    (await readStore()).records,
    organizationId,
    owner,
    endpoint,
  );
  if (!stored) return null;
  const currentOwner = await resolveCredentialOwner(
    organizationId,
    expectedBaseUrl,
    gatewayId,
  );
  if (
    currentOwner?.accountId !== owner.accountId ||
    currentOwner.key !== owner.key
  )
    return null;
  return decrypt(storage, stored);
}

/**
 * Whether this computer can send through the organization's gateway: a
 * non-empty key saved for `baseUrl`, or for the URL the account reports when
 * it is omitted. `gatewayId` names the gateway; omitted means the default.
 */
export async function hasUsableModelGatewayCredential(
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): Promise<boolean> {
  const credential = await loadModelGatewayCredential(
    organizationId,
    baseUrl,
    gatewayId,
  );
  return credential !== null && credential.apiKey.trim() !== '';
}

/**
 * Whether this account has a non-empty key for the organization's gateway,
 * saved for any endpoint. Only status reads it: a key for an older endpoint
 * means the gateway was set up here and needs its key saved again, never
 * that it can send.
 */
export async function hasModelGatewayCredential(
  organizationId: string,
  gatewayId?: string,
): Promise<boolean> {
  const target = await deviceGatewayTarget(organizationId);
  if (target === 'refused') return false;
  if (target === 'device') {
    const credential = await withDeviceStorage(() =>
      loadLocalModelGatewayCredential(),
    );
    return credential !== null && credential.apiKey.trim() !== '';
  }
  const storage = availableStorage();
  const owner = await resolveCredentialOwner(
    organizationId,
    undefined,
    gatewayId,
  );
  const stored = owner
    ? pickGatewayRecord(
        (await readStore()).records,
        organizationId,
        owner,
        null,
      )
    : undefined;
  return stored !== undefined && decrypt(storage, stored).apiKey.trim() !== '';
}

/**
 * Before a key is written into the legacy slot for the default, a record
 * there that belongs to another gateway (the default before it) moves to that
 * gateway's own slot, so making another gateway the default never loses or
 * hands over a key.
 */
function moveForeignLegacyRecords(
  file: StoredGatewayCredentialFile,
  organizationId: string,
  slot: Pick<CredentialSlot, 'accountId' | 'gatewayId'>,
): boolean {
  let moved = false;
  for (const [key, record] of Object.entries(file.records)) {
    if (
      record.accountId !== slot.accountId ||
      record.organizationId !== organizationId ||
      record.gatewayId === undefined ||
      record.gatewayId === slot.gatewayId ||
      !isLegacySlot(key, slot.accountId, organizationId)
    )
      continue;
    const own = credentialKey(slot.accountId, organizationId, record.gatewayId);
    const current = file.records[own];
    if (
      !current ||
      Date.parse(current.updatedAt) < Date.parse(record.updatedAt)
    )
      file.records[own] = record;
    delete file.records[key];
    moved = true;
  }
  return moved;
}

export async function saveModelGatewayCredential(input: {
  organizationId: string;
  apiKey: string;
  baseUrlAtSave: string;
  /** The gateway the key is for; omitted means the default. */
  gatewayId?: string;
  lastValidatedAt?: string;
  /** A successful validation, independent of routing rejection state. */
  validated?: boolean;
  lastError?: string;
  expectedAccountId?: string;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  const target = await deviceGatewayTarget(input.organizationId);
  if (target !== 'account') {
    if (
      target === 'refused' ||
      (input.expectedAccountId !== undefined &&
        input.expectedAccountId !== LOCAL_MODEL_GATEWAY_ACCOUNT_ID)
    )
      throw new GatewayCredentialOutsideAccountPolicyError();
    await withDeviceStorage(() => saveLocalModelGatewayCredential(input));
    return;
  }
  const storage = availableStorage();
  const apiKey = input.apiKey.trim();
  if (apiKey) storage.assertCanWrite();
  const owner = await resolveCredentialOwner(
    input.organizationId,
    input.baseUrlAtSave,
    input.gatewayId,
  );
  if (
    !owner ||
    (input.expectedAccountId !== undefined &&
      owner.accountId !== input.expectedAccountId)
  ) {
    throw new GatewayCredentialOutsideAccountPolicyError();
  }
  await queueMutation(
    async (file) => {
      const current = await resolveCredentialOwner(
        input.organizationId,
        input.baseUrlAtSave,
        input.gatewayId,
      );
      if (
        !current ||
        current.accountId !== owner.accountId ||
        current.key !== owner.key
      )
        throw new GatewayCredentialAccountChangedError(
          'Gateway account or authorization changed',
        );
      input.signal?.throwIfAborted();
      const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrlAtSave);
      if (apiKey && !baseUrl) throw new Error('Invalid gateway endpoint');
      const owned = Object.entries(file.records).filter(([key, record]) =>
        recordBelongsToSlot(key, record, input.organizationId, owner),
      );
      if (!apiKey) {
        // Clearing one gateway's key leaves the owner's other gateways'.
        owned.forEach(([key]) => delete file.records[key]);
        return;
      }
      if (owner.legacy)
        moveForeignLegacyRecords(file, input.organizationId, owner);
      const stagedKey = stagedCredentialKey(
        owner.accountId,
        input.organizationId,
        owner.legacy ? null : (owner.gatewayId ?? null),
        baseUrl,
      );
      const existing = file.records[owner.key];
      // Keep the active endpoint intact until the matching hosted config saves.
      const key =
        existing &&
        normalizeModelGatewayBaseUrl(existing.baseUrlAtSave) !== baseUrl
          ? stagedKey
          : owner.key;
      input.signal?.throwIfAborted();
      const previousTimes = owned
        .map(([, record]) => Date.parse(record.updatedAt))
        .filter(Number.isFinite);
      const updatedAt = new Date(
        Math.max(Date.now(), ...previousTimes.map((time) => time + 1)),
      ).toISOString();
      if (key === owner.key) delete file.records[stagedKey];
      // The default's key took over the legacy slot: its copy in a gateway
      // slot from before it was the default is superseded.
      if (owner.legacy && owner.gatewayId)
        owned.forEach(([ownedKey]) => {
          if (
            isGatewaySlot(
              ownedKey,
              owner.accountId,
              input.organizationId,
              owner.gatewayId ?? '',
            )
          )
            delete file.records[ownedKey];
        });
      // A gateway that is no longer the default drops its old legacy copy.
      if (!owner.legacy)
        owned.forEach(([ownedKey]) => {
          if (isLegacySlot(ownedKey, owner.accountId, input.organizationId))
            delete file.records[ownedKey];
        });
      file.records[key] = {
        accountId: owner.accountId,
        organizationId: input.organizationId,
        encryptedApiKeyBase64: storage.encrypt(apiKey).toString('base64'),
        baseUrlAtSave: baseUrl ?? input.baseUrlAtSave,
        updatedAt,
        lastValidatedAt: input.lastValidatedAt,
        validated: input.validated,
        lastError: input.lastError,
        ...(owner.gatewayId ? { gatewayId: owner.gatewayId } : {}),
      };
    },
    { requiresWrite: Boolean(apiKey), replaceOwnerlessLegacy: true },
  );
}

/**
 * Delete stored keys (active and staged) after a gateway was removed: every
 * key of the organization, or with `gatewayId` only that gateway's. The
 * owner resolves without an endpoint, because the removed gateway no longer
 * has one. Returns `unauthorized`, deleting nothing, when the current
 * account is not `expectedAccountId` or is not authorized for the org, and
 * `nothing-to-clear` when this device stored no key for it.
 */
export async function clearModelGatewayCredential(
  organizationId: string,
  expectedAccountId?: string,
  gatewayId?: string,
): Promise<'cleared' | 'nothing-to-clear' | 'unauthorized'> {
  const target = await deviceGatewayTarget(organizationId);
  if (target !== 'account') {
    if (
      target === 'refused' ||
      (expectedAccountId !== undefined &&
        expectedAccountId !== LOCAL_MODEL_GATEWAY_ACCOUNT_ID)
    )
      return 'unauthorized';
    return (await withDeviceStorage(clearLocalModelGatewayCredentials))
      ? 'cleared'
      : 'nothing-to-clear';
  }
  const owner = await resolveCredentialOwner(organizationId);
  if (
    !owner ||
    (expectedAccountId !== undefined && owner.accountId !== expectedAccountId)
  )
    return 'unauthorized';
  // The removed gateway may already be gone from the account, so its slot
  // is named by its id: the default's legacy key goes only if it names it.
  const slot: CredentialSlot | null = gatewayId
    ? {
        accountId: owner.accountId,
        key: credentialKey(owner.accountId, organizationId, gatewayId),
        legacy: owner.gatewayId === gatewayId,
        gatewayId,
      }
    : null;
  // An ownerless legacy store holds no record this account could own, so the
  // skipped mutation still leaves nothing of this owner's behind.
  let deleted = false;
  await queueMutation((file) => {
    Object.entries(file.records).forEach(([key, record]) => {
      if (
        slot
          ? recordBelongsToSlot(key, record, organizationId, slot)
          : record.accountId === owner.accountId &&
            record.organizationId === organizationId
      ) {
        delete file.records[key];
        deleted = true;
      }
    });
    return deleted ? undefined : 'unchanged';
  });
  return deleted ? 'cleared' : 'nothing-to-clear';
}

/**
 * Delete the account's keys (active and staged) for an organization that were
 * saved for the URL with `baseUrlFingerprint`, once its gateway has moved off
 * that URL or been removed. With `gatewayId` only that gateway's keys go, so
 * another gateway at the same URL keeps its own. Ownership is the account
 * alone: a removed gateway no longer authorizes the organization, and
 * deleting this account's own record is always safe. Keys for any other URL,
 * such as one staged for a gateway being set up, stay; the newest of them
 * takes over an emptied active slot.
 */
export async function clearModelGatewayCredentialsForEndpoint(input: {
  accountId: string;
  organizationId: string;
  baseUrlFingerprint: string;
  gatewayId?: string;
  /** The gateway was the default when its key was saved without an id. */
  wasDefault?: boolean;
}): Promise<boolean> {
  const slot: CredentialSlot | null = input.gatewayId
    ? {
        accountId: input.accountId,
        key: credentialKey(
          input.accountId,
          input.organizationId,
          input.gatewayId,
        ),
        legacy: input.wasDefault === true,
        gatewayId: input.gatewayId,
      }
    : null;
  let deleted = false;
  await queueMutation(async (file) => {
    const read = await readCanopyCloudAccountWithStatus();
    // An unreadable account says nothing about the gateway: fail, so the
    // caller tries again, rather than report the clear as done.
    if (read.status === 'error') throw read.error;
    if (read.status !== 'ok')
      throw new GatewayCredentialStorageUnavailableError(
        read.secureStorageFailure,
      );
    if (!read.entry || read.entry.account?.id.trim() !== input.accountId)
      return 'unchanged';
    // While the clear waited, the gateway may have come back to this URL, or
    // a newer account may no longer say where it is: either keeps the key.
    const reported = reportedGatewayFingerprint(
      read.entry,
      input.organizationId,
      input.gatewayId,
    );
    if (reported === undefined || reported === input.baseUrlFingerprint)
      return 'unchanged';
    // The current default keeps its key in the legacy slot, so that is the
    // slot a staged key takes over.
    const isCurrentDefault =
      slot !== null &&
      slot.gatewayId ===
        defaultModelGatewayId(read.entry, input.organizationId);
    const activeKey =
      slot && !isCurrentDefault
        ? slot.key
        : credentialKey(input.accountId, input.organizationId);
    const owned = Object.entries(file.records).filter(([key, record]) =>
      slot
        ? recordBelongsToSlot(key, record, input.organizationId, slot)
        : record.accountId === input.accountId &&
          record.organizationId === input.organizationId,
    );
    owned.forEach(([key, record]) => {
      if (
        gatewayUrlFingerprint(record.baseUrlAtSave) === input.baseUrlFingerprint
      ) {
        delete file.records[key];
        deleted = true;
      }
    });
    if (!deleted) return 'unchanged';
    if (file.records[activeKey]) return;
    const [newestKey, newest] =
      owned
        .filter(
          ([key]) =>
            file.records[key] !== undefined &&
            (slot === null ||
              isCurrentDefault ||
              isGatewaySlot(
                key,
                input.accountId,
                input.organizationId,
                slot.gatewayId ?? '',
              )),
        )
        .sort(
          ([, left], [, right]) =>
            Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
        )[0] ?? [];
    if (newestKey === undefined || newest === undefined) return;
    delete file.records[newestKey];
    file.records[activeKey] = newest;
  });
  return deleted;
}

/**
 * Every gateway this account holds a key for under `organizationId`, by id:
 * its own slots, and legacy records that name it. Keys saved by earlier
 * builds name none and are left out.
 */
export async function listModelGatewayCredentialGatewayIds(
  accountId: string,
  organizationId: string,
): Promise<string[]> {
  const file = await readStore();
  const ids = new Set<string>();
  for (const [key, record] of Object.entries(file.records)) {
    if (
      record.accountId !== accountId ||
      record.organizationId !== organizationId
    )
      continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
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
 * Delete every key this account holds for a gateway its owner removed,
 * whatever URL each was saved for: the gateway's own slots and legacy records
 * that name it. Under the store queue the account is read again, and a
 * gateway it still routes or names as the default keeps its keys.
 */
export async function clearModelGatewayCredentialsForRemovedGateway(input: {
  accountId: string;
  organizationId: string;
  gatewayId: string;
}): Promise<boolean> {
  const slot: CredentialSlot = {
    accountId: input.accountId,
    key: credentialKey(input.accountId, input.organizationId, input.gatewayId),
    legacy: false,
    gatewayId: input.gatewayId,
  };
  let deleted = false;
  await queueMutation(async (file) => {
    const read = await readCanopyCloudAccountWithStatus();
    if (read.status === 'error') throw read.error;
    if (read.status !== 'ok')
      throw new GatewayCredentialStorageUnavailableError(
        read.secureStorageFailure,
      );
    if (!read.entry || read.entry.account?.id.trim() !== input.accountId)
      return 'unchanged';
    if (
      defaultModelGatewayId(read.entry, input.organizationId) ===
        input.gatewayId ||
      ownerGatewayPolicies(read.entry, input.organizationId).some(
        (policy) => policy.gatewayId === input.gatewayId,
      )
    )
      return 'unchanged';
    for (const [key, record] of Object.entries(file.records)) {
      if (!recordBelongsToSlot(key, record, input.organizationId, slot))
        continue;
      delete file.records[key];
      deleted = true;
    }
    return deleted ? undefined : 'unchanged';
  });
  return deleted;
}

/** Persist a gateway-issued runtime rejection without exposing or replacing the key. */
export async function markModelGatewayCredentialRejected(
  organizationId: string,
  lastError: string,
  expectedUpdatedAt?: string,
  expectedAccountId?: string,
  gatewayId?: string,
): Promise<boolean> {
  const target = await deviceGatewayTarget(organizationId);
  if (target !== 'account') {
    if (
      target === 'refused' ||
      (expectedAccountId !== undefined &&
        expectedAccountId !== LOCAL_MODEL_GATEWAY_ACCOUNT_ID)
    )
      return false;
    return withDeviceStorage(() =>
      markLocalModelGatewayCredentialRejected(lastError, expectedUpdatedAt),
    );
  }
  const owner = await resolveCredentialOwner(
    organizationId,
    undefined,
    gatewayId,
  );
  if (
    !owner ||
    (expectedAccountId !== undefined && owner.accountId !== expectedAccountId)
  )
    return false;
  let updated = false;
  await queueMutation((file) => {
    // Only this gateway's keys: a rejection never marks another gateway's.
    const record = expectedUpdatedAt
      ? Object.entries(file.records).find(
          ([key, candidate]) =>
            recordBelongsToSlot(key, candidate, organizationId, owner) &&
            candidate.updatedAt === expectedUpdatedAt,
        )?.[1]
      : pickGatewayRecord(file.records, organizationId, owner, null);
    if (!record) return;
    if (expectedUpdatedAt && record.updatedAt !== expectedUpdatedAt) return;
    record.lastError = lastError;
    record.validated = false;
    record.lastValidatedAt = new Date().toISOString();
    updated = true;
  });
  return updated;
}

export function isModelGatewayCredentialStorageAvailable(): boolean {
  return getSecretStoragePolicy().isWriteAvailable();
}

export function resetModelGatewayCredentialStoreForTests(): void {
  mutationQueue = Promise.resolve();
}

/** Checks cached authorization before any local discovery or secure mutation. */
export async function authorizeModelGatewayCredential(
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): Promise<{ accountId: string }> {
  const target = await deviceGatewayTarget(organizationId);
  if (target === 'device') return { accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID };
  const owner =
    target === 'account'
      ? await resolveCredentialOwner(organizationId, baseUrl, gatewayId)
      : null;
  if (!owner) throw new GatewayCredentialAuthorizationUnavailableError();
  return { accountId: owner.accountId };
}

/**
 * Each owner's default gateway as `entry` names it: what the legacy claim
 * stamps on unnamed keys at that gateway's URL.
 */
export function legacyClaimDefaults(entry: GatewayOwnerFields | null): {
  organizationId: string;
  gatewayId: string;
  baseUrlFingerprint: string;
}[] {
  if (!entry) return [];
  const organizationIds = new Set<string>([
    ...(entry.personalOrganizationId ? [entry.personalOrganizationId] : []),
    ...(entry.organizationModelGatewayConfigs ?? []).map(
      (config) => config.organizationId,
    ),
    ...(entry.enforcedSettings ?? []).map((org) => org.organizationId),
  ]);
  return [...organizationIds].flatMap((organizationId) => {
    const gatewayId = defaultModelGatewayId(entry, organizationId);
    const baseUrlFingerprint = defaultModelGatewayFingerprint(
      entry,
      organizationId,
    );
    return gatewayId && baseUrlFingerprint
      ? [{ organizationId, gatewayId, baseUrlFingerprint }]
      : [];
  });
}

/**
 * Name the default gateway on keys earlier builds saved into the legacy
 * slot, while the account still says which gateway that is. Without it, a
 * later change of default would hand the old default's key to the new one
 * when both sit at the same URL. Runs on account updates; a no-op once every
 * legacy key names its gateway.
 */
export async function claimLegacyModelGatewayCredentials(
  entry: GatewayOwnerFields | null,
): Promise<void> {
  const accountId = entry?.account?.id.trim();
  if (!entry || !accountId) return;
  const defaults = new Map<
    string,
    { gatewayId: string; fingerprint: string }
  >();
  for (const named of legacyClaimDefaults(entry))
    defaults.set(named.organizationId, {
      gatewayId: named.gatewayId,
      fingerprint: named.baseUrlFingerprint,
    });
  if (defaults.size === 0) return;
  await queueMutation((file) => {
    let changed = false;
    for (const [key, record] of Object.entries(file.records)) {
      const owner = defaults.get(record.organizationId);
      // A key saved for another URL was not the default's; it stays unnamed
      // (and unusable until a gateway returns to its URL).
      if (
        owner === undefined ||
        record.accountId !== accountId ||
        record.gatewayId !== undefined ||
        !isLegacySlot(key, accountId, record.organizationId) ||
        gatewayUrlFingerprint(record.baseUrlAtSave) !== owner.fingerprint
      )
        continue;
      record.gatewayId = owner.gatewayId;
      changed = true;
    }
    // A default whose key sits in its own gateway slot (saved by id before
    // the account named it the default) moves to the legacy slot older
    // builds read. A key there of another gateway (the default before it)
    // first moves to that gateway's own slot; an unnamed key there stays.
    for (const [organizationId, owner] of defaults) {
      const legacyKey = credentialKey(accountId, organizationId);
      const ownKey = credentialKey(accountId, organizationId, owner.gatewayId);
      const own = file.records[ownKey];
      if (!own) continue;
      if (
        moveForeignLegacyRecords(file, organizationId, {
          accountId,
          gatewayId: owner.gatewayId,
        })
      )
        changed = true;
      if (file.records[legacyKey]) continue;
      delete file.records[ownKey];
      file.records[legacyKey] = { ...own, gatewayId: owner.gatewayId };
      changed = true;
    }
    return changed ? undefined : 'unchanged';
  });
}

/**
 * Move the device gateway's key for `baseUrl` into the signed-in account's
 * slot for its Personal organization's default gateway, re-keying the
 * ciphertext without decrypting it. The sign-in migration stays single: it
 * compares against the default only. When the account already holds a key
 * for that endpoint, the more recently saved of the two wins.
 */
export async function adoptLocalModelGatewayCredential(input: {
  accountId: string;
  organizationId: string;
  baseUrl: string;
}): Promise<'adopted' | 'exists' | 'no-key' | 'unauthorized'> {
  const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
  if (!baseUrl) return 'no-key';
  const local = await readLocalModelGatewayCredentialCiphertext(baseUrl);
  if (!local) return 'no-key';
  const owner = await resolveCredentialOwner(input.organizationId, baseUrl);
  if (!owner || owner.accountId !== input.accountId) return 'unauthorized';
  let outcome: 'adopted' | 'exists' = 'exists';
  await queueMutation(
    async (file) => {
      const current = await resolveCredentialOwner(
        input.organizationId,
        baseUrl,
      );
      if (current?.accountId !== owner.accountId)
        throw new Error('Gateway account or authorization changed');
      // The newest key the default holds for this endpoint, active or staged.
      const held = Object.entries(file.records)
        .filter(
          ([key, record]) =>
            recordBelongsToSlot(key, record, input.organizationId, current) &&
            normalizeModelGatewayBaseUrl(record.baseUrlAtSave) === baseUrl,
        )
        .sort(
          ([, a], [, b]) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        )[0];
      if (held && Date.parse(held[1].updatedAt) >= Date.parse(local.updatedAt))
        return 'unchanged';
      moveForeignLegacyRecords(file, input.organizationId, current);
      const key =
        held?.[0] ??
        (file.records[current.key]
          ? stagedCredentialKey(
              current.accountId,
              input.organizationId,
              null,
              baseUrl,
            )
          : current.key);
      file.records[key] = {
        accountId: owner.accountId,
        organizationId: input.organizationId,
        encryptedApiKeyBase64: local.encryptedApiKeyBase64,
        baseUrlAtSave: baseUrl,
        updatedAt: new Date().toISOString(),
        ...(local.lastValidatedAt
          ? { lastValidatedAt: local.lastValidatedAt }
          : {}),
        ...(local.validated === undefined
          ? {}
          : { validated: local.validated }),
        ...(local.lastError ? { lastError: local.lastError } : {}),
        ...(current.gatewayId ? { gatewayId: current.gatewayId } : {}),
      };
      outcome = 'adopted';
    },
    { requiresWrite: true, replaceOwnerlessLegacy: true },
  );
  return outcome;
}
