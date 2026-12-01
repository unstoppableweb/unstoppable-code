import 'server-only';
import {
  PROVIDER_KEY_ERROR_CODES,
  PROVIDER_KEY_MAX_LENGTH,
  PROVIDER_KEY_PROVIDERS,
  type ProviderKeyErrorCode,
  type ProviderKeyProvider,
  type ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  probeProviderKey,
  PROVIDER_KEY_PROVIDER_NAMES,
  type ProviderKeyProbeResult,
} from './provider-key-probe';

/**
 * A person's own Anthropic and OpenAI API keys for cloud chats. One key per
 * (person, provider), envelope-encrypted with its AAD bound to the person and
 * the provider. The key never leaves this module except through
 * `resolveProviderKey`, for server-side use within one request.
 */

const log = loggerFor('model-provider-keys');

/** Saves allowed per person per hour, failed probes included. */
export const PROVIDER_KEY_SAVES_PER_HOUR = 10;

const PRISMA_PROVIDER = {
  anthropic: 'ANTHROPIC',
  openai: 'OPENAI',
} as const satisfies Record<ProviderKeyProvider, string>;

export type ProviderKeyErrorKind =
  | 'flag_off'
  | 'user_unavailable'
  | 'invalid'
  | 'rejected'
  | 'unreachable'
  | 'changed'
  | 'storage_unavailable'
  | 'rate_limited';

const ERROR_SHAPE: Record<
  ProviderKeyErrorKind,
  { readonly status: number; readonly code: ProviderKeyErrorCode | null }
> = {
  flag_off: { status: 404, code: null },
  user_unavailable: { status: 403, code: null },
  invalid: { status: 400, code: null },
  rejected: { status: 400, code: PROVIDER_KEY_ERROR_CODES.rejected },
  unreachable: { status: 502, code: PROVIDER_KEY_ERROR_CODES.unreachable },
  changed: { status: 409, code: PROVIDER_KEY_ERROR_CODES.changed },
  storage_unavailable: {
    status: 503,
    code: PROVIDER_KEY_ERROR_CODES.storageUnavailable,
  },
  rate_limited: { status: 429, code: PROVIDER_KEY_ERROR_CODES.rateLimited },
};

function errorMessage(
  kind: ProviderKeyErrorKind,
  provider: ProviderKeyProvider | null,
): string {
  const name = provider
    ? PROVIDER_KEY_PROVIDER_NAMES[provider]
    : 'The provider';
  switch (kind) {
    case 'flag_off':
    case 'user_unavailable':
      return 'Model provider keys are unavailable.';
    case 'invalid':
      return 'Enter an API key.';
    case 'rejected':
      return `${name} rejected this key. Check it and try again.`;
    case 'unreachable':
      return `${name} couldn't be reached. Try again.`;
    case 'changed':
      return 'Your key changed. Try again.';
    case 'storage_unavailable':
      return "Your key can't be saved right now. Try again.";
    case 'rate_limited':
      return 'Too many attempts. Try again later.';
  }
}

/** A typed failure. Its message never contains key material. */
export class ProviderKeyError extends Error {
  readonly status: number;
  readonly code: ProviderKeyErrorCode | null;
  readonly retryAfterSeconds: number | null;
  constructor(
    readonly kind: ProviderKeyErrorKind,
    provider: ProviderKeyProvider | null = null,
    retryAfterSeconds: number | null = null,
  ) {
    super(errorMessage(kind, provider));
    this.name = 'ProviderKeyError';
    this.status = ERROR_SHAPE[kind].status;
    this.code = ERROR_SHAPE[kind].code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type ProviderKeyResolution =
  | {
      readonly ok: true;
      readonly apiKey: string;
      /** Pass to `markProviderKeyRejected` so a newer key is never marked. */
      readonly revision: number;
      readonly modelIds: readonly string[];
      readonly modelsListed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'flag_off'
        | 'user_unavailable'
        | 'no_key'
        | 'rejected'
        | 'decrypt_failed';
    };

interface KeyRow {
  readonly apiKeyEnc: string | null;
  readonly keyVersion: string | null;
  readonly keyHint: string | null;
  readonly modelIds: readonly string[];
  readonly modelsListed: boolean;
  readonly revision: number;
  readonly validatedAt: Date | null;
  readonly lastRejectedAt: Date | null;
}

const KEY_ROW_SELECT = {
  apiKeyEnc: true,
  keyVersion: true,
  keyHint: true,
  modelIds: true,
  modelsListed: true,
  revision: true,
  validatedAt: true,
  lastRejectedAt: true,
} as const;

function aadOf(userExternalId: string, provider: ProviderKeyProvider): string {
  if (userExternalId.includes(AAD_FIELD_SEPARATOR))
    throw new Error('invalid_scope');
  return ['cloud-provider-key', userExternalId.toLowerCase(), provider].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** An eligible signed-in person, or null. */
async function loadUser(userId: number): Promise<{
  readonly id: number;
  readonly externalId: string;
  readonly email: string;
} | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      externalId: true,
      isAnonymous: true,
      isServiceAccount: true,
      status: true,
    },
  });
  if (
    !user ||
    user.isAnonymous ||
    user.isServiceAccount ||
    user.status !== 'ACTIVE'
  )
    return null;
  return { id: user.id, externalId: user.externalId, email: user.email };
}

async function requireUser(userId: number) {
  const user = await loadUser(userId);
  if (!user) throw new ProviderKeyError('user_unavailable');
  if (!(await isCloudProviderKeysEnabled(user)))
    throw new ProviderKeyError('flag_off');
  return user;
}

/** Whether the provider-keys flag is on for this person. Never throws. */
export async function providerKeysEnabledFor(userId: number): Promise<boolean> {
  try {
    const user = await loadUser(userId);
    return user !== null && (await isCloudProviderKeysEnabled(user));
  } catch {
    return false;
  }
}

function statusOf(
  provider: ProviderKeyProvider,
  row: KeyRow | null,
): ProviderKeyStatus {
  const hasKey = Boolean(row?.apiKeyEnc && row.keyVersion);
  return {
    provider,
    status: !hasKey ? 'none' : row?.lastRejectedAt ? 'rejected' : 'saved',
    keyHint: hasKey ? (row?.keyHint ?? null) : null,
    modelCount: hasKey && row?.modelsListed ? row.modelIds.length : 0,
    modelsListed: hasKey ? (row?.modelsListed ?? false) : false,
    savedAt: hasKey ? (row?.validatedAt?.toISOString() ?? null) : null,
    revision: row?.revision ?? 0,
  };
}

async function readRow(
  userId: number,
  provider: ProviderKeyProvider,
): Promise<KeyRow | null> {
  return prisma.cloudProviderKey.findUnique({
    where: {
      userId_provider: { userId, provider: PRISMA_PROVIDER[provider] },
    },
    select: KEY_ROW_SELECT,
  });
}

export async function readProviderKeyStatuses(
  userId: number,
): Promise<ProviderKeyStatus[]> {
  await requireUser(userId);
  let rows: Array<KeyRow & { provider: 'ANTHROPIC' | 'OPENAI' }>;
  try {
    rows = await prisma.cloudProviderKey.findMany({
      where: { userId },
      select: { ...KEY_ROW_SELECT, provider: true },
    });
  } catch {
    throw new ProviderKeyError('storage_unavailable');
  }
  return PROVIDER_KEY_PROVIDERS.map((provider) =>
    statusOf(
      provider,
      rows.find((row) => row.provider === PRISMA_PROVIDER[provider]) ?? null,
    ),
  );
}

/** Printable ASCII with no spaces: anything else can't be a provider key. */
const KEY_SHAPE = /^[\x21-\x7e]+$/;

/** The trimmed key, or a typed `invalid` refusal before any probe. */
export function normalizeProviderApiKey(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > PROVIDER_KEY_MAX_LENGTH)
    throw new ProviderKeyError('invalid');
  if (!KEY_SHAPE.test(key)) throw new ProviderKeyError('invalid');
  return key;
}

/**
 * One fixed one-hour window per person, shared across replicas: a single
 * atomic upsert counts the attempt. Fails closed as `storage_unavailable`.
 */
async function consumeSaveAttempt(userId: number): Promise<void> {
  let row: { request_count: number; retry_after_seconds: number } | undefined;
  try {
    [row] = await prisma.$queryRaw<
      Array<{ request_count: number; retry_after_seconds: number }>
    >`
    INSERT INTO cloud_provider_key_save_rate_limits (user_id, window_started_at, request_count, updated_at)
    VALUES (${userId}, clock_timestamp(), 1, clock_timestamp())
    ON CONFLICT (user_id) DO UPDATE SET
      request_count = CASE
        WHEN cloud_provider_key_save_rate_limits.window_started_at <= EXCLUDED.window_started_at - interval '1 hour'
          THEN 1
        ELSE LEAST(cloud_provider_key_save_rate_limits.request_count + 1, ${PROVIDER_KEY_SAVES_PER_HOUR + 1})
      END,
      window_started_at = CASE
        WHEN cloud_provider_key_save_rate_limits.window_started_at <= EXCLUDED.window_started_at - interval '1 hour'
          THEN EXCLUDED.window_started_at
        ELSE cloud_provider_key_save_rate_limits.window_started_at
      END,
      updated_at = clock_timestamp()
    RETURNING request_count,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + interval '1 hour' - clock_timestamp()))))::integer AS retry_after_seconds
  `;
  } catch {
    throw new ProviderKeyError('storage_unavailable');
  }
  if (row === undefined) throw new ProviderKeyError('storage_unavailable');
  if (row.request_count > PROVIDER_KEY_SAVES_PER_HOUR)
    throw new ProviderKeyError('rate_limited', null, row.retry_after_seconds);
}

/** Last four characters only, never more. */
const keyHintOf = (key: string): string => key.slice(-4);

/** Injectable for tests. */
export const PROVIDER_KEY_SERVICE_DEPS: {
  probe: (
    provider: ProviderKeyProvider,
    apiKey: string,
  ) => Promise<ProviderKeyProbeResult>;
} = { probe: probeProviderKey };

/**
 * Probes the key with its provider, then compare-and-sets under a lock. The
 * probe runs outside the transaction. A rejected or unreachable probe leaves
 * any saved key untouched. `expectedRevision` omitted means last write wins.
 */
export async function saveProviderKey(input: {
  readonly userId: number;
  readonly provider: ProviderKeyProvider;
  readonly apiKey: string;
  readonly expectedRevision?: number;
}): Promise<ProviderKeyStatus> {
  const { provider } = input;
  const user = await requireUser(input.userId);
  const apiKey = normalizeProviderApiKey(input.apiKey);
  await consumeSaveAttempt(user.id);
  const probe = await PROVIDER_KEY_SERVICE_DEPS.probe(provider, apiKey);
  if (probe.status === 'rejected')
    throw new ProviderKeyError('rejected', provider);
  if (probe.status === 'unreachable')
    throw new ProviderKeyError('unreachable', provider);
  // The flag may have turned off during the probe.
  await requireUser(user.id);
  let sealed: { envelope: string; keyVersion: string };
  try {
    sealed = encryptSecret(apiKey, aadOf(user.externalId, provider));
  } catch {
    throw new ProviderKeyError('storage_unavailable');
  }
  const data = {
    apiKeyEnc: sealed.envelope,
    keyVersion: sealed.keyVersion,
    keyHint: keyHintOf(apiKey),
    modelIds: [...probe.modelIds],
    modelsListed: probe.modelsListed,
    validatedAt: new Date(),
    lastRejectedAt: null,
  };
  const prismaProvider = PRISMA_PROVIDER[provider];
  let saved: KeyRow;
  try {
    saved = await prisma.$transaction(async (tx) => {
      // The person's row first: serializes saves and removals per person,
      // even before any key row exists.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT id FROM cloud_provider_keys WHERE user_id = ${user.id} AND provider = ${prismaProvider}::"CloudModelProvider" FOR UPDATE`;
      const current = await tx.cloudProviderKey.findUnique({
        where: {
          userId_provider: { userId: user.id, provider: prismaProvider },
        },
        select: { revision: true },
      });
      if (
        input.expectedRevision !== undefined &&
        (current?.revision ?? 0) !== input.expectedRevision
      )
        throw new ProviderKeyError('changed');
      return tx.cloudProviderKey.upsert({
        where: {
          userId_provider: { userId: user.id, provider: prismaProvider },
        },
        create: {
          userId: user.id,
          provider: prismaProvider,
          ...data,
          revision: 1,
        },
        update: { ...data, revision: { increment: 1 } },
        select: KEY_ROW_SELECT,
      });
    });
  } catch (error) {
    if (error instanceof ProviderKeyError) throw error;
    throw new ProviderKeyError('storage_unavailable');
  }
  log.info('Provider key saved', { provider, revision: saved.revision });
  return statusOf(provider, saved);
}

/**
 * Clears the key fields (or creates a cleared row) rather than deleting, so
 * the revision always advances and a save that probed before this removal
 * fails its compare-and-set. Clearing a key that doesn't exist succeeds.
 */
export async function removeProviderKey(input: {
  readonly userId: number;
  readonly provider: ProviderKeyProvider;
  readonly expectedRevision?: number;
}): Promise<ProviderKeyStatus> {
  const { provider } = input;
  const user = await requireUser(input.userId);
  const prismaProvider = PRISMA_PROVIDER[provider];
  const cleared = {
    apiKeyEnc: null,
    keyVersion: null,
    keyHint: null,
    modelIds: [],
    modelsListed: false,
    validatedAt: null,
    lastRejectedAt: null,
  };
  let row: KeyRow;
  try {
    row = await prisma.$transaction(async (tx) => {
      // The person's row lock, which saves take too, serializes this clear
      // with every save, so no key-row lock is needed.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR NO KEY UPDATE`;
      const current = await tx.cloudProviderKey.findUnique({
        where: {
          userId_provider: { userId: user.id, provider: prismaProvider },
        },
        select: { revision: true, apiKeyEnc: true },
      });
      // Clearing a key that doesn't exist succeeds, so a retried clear whose
      // first attempt landed isn't refused for the revision it advanced.
      if (
        input.expectedRevision !== undefined &&
        current?.apiKeyEnc != null &&
        current.revision !== input.expectedRevision
      )
        throw new ProviderKeyError('changed');
      return tx.cloudProviderKey.upsert({
        where: {
          userId_provider: { userId: user.id, provider: prismaProvider },
        },
        create: {
          userId: user.id,
          provider: prismaProvider,
          ...cleared,
          revision: 1,
        },
        update: { ...cleared, revision: { increment: 1 } },
        select: KEY_ROW_SELECT,
      });
    });
  } catch (error) {
    if (error instanceof ProviderKeyError) throw error;
    throw new ProviderKeyError('storage_unavailable');
  }
  log.info('Provider key removed', { provider, revision: row.revision });
  return statusOf(provider, row);
}

/**
 * For the proxy on a provider 401. Compare-and-set on `revision`, so a late
 * rejection of a request made with an older key never marks a newer one.
 */
export async function markProviderKeyRejected(input: {
  readonly userId: number;
  readonly provider: ProviderKeyProvider;
  readonly revision: number;
}): Promise<void> {
  const { count } = await prisma.cloudProviderKey.updateMany({
    where: {
      userId: input.userId,
      provider: PRISMA_PROVIDER[input.provider],
      revision: input.revision,
      apiKeyEnc: { not: null },
      lastRejectedAt: null,
    },
    data: { lastRejectedAt: new Date() },
  });
  if (count > 0)
    log.info('Provider key marked rejected', {
      provider: input.provider,
      revision: input.revision,
    });
}

/**
 * Server-only: the person's usable key for a provider. Fails closed; every
 * failure reason means "do not route through this key". The decrypted key
 * lives only for the caller's request and is never cached. "Usable key"
 * everywhere means this returns `ok: true`.
 */
export async function resolveProviderKey(input: {
  readonly userId: number;
  readonly provider: ProviderKeyProvider;
}): Promise<ProviderKeyResolution> {
  const user = await loadUser(input.userId);
  if (!user) return { ok: false, reason: 'user_unavailable' };
  if (!(await isCloudProviderKeysEnabled(user)))
    return { ok: false, reason: 'flag_off' };
  const row = await readRow(user.id, input.provider);
  if (!row?.apiKeyEnc || !row.keyVersion)
    return { ok: false, reason: 'no_key' };
  if (row.lastRejectedAt) return { ok: false, reason: 'rejected' };
  try {
    return {
      ok: true,
      apiKey: decryptSecret(
        row.apiKeyEnc,
        row.keyVersion,
        aadOf(user.externalId, input.provider),
      ),
      revision: row.revision,
      modelIds: row.modelIds,
      modelsListed: row.modelsListed,
    };
  } catch {
    log.warn('Provider key could not be decrypted', {
      provider: input.provider,
      revision: row.revision,
    });
    return { ok: false, reason: 'decrypt_failed' };
  }
}

/**
 * Which providers have a saved, not-rejected key, without decrypting. For
 * catalog and funding reads that must not hold key material; a send still
 * goes through `resolveProviderKey`.
 */
export async function readSavedProviderKeys(userId: number): Promise<
  ReadonlyArray<{
    readonly provider: ProviderKeyProvider;
    readonly modelIds: readonly string[];
    readonly modelsListed: boolean;
  }>
> {
  if (!(await providerKeysEnabledFor(userId))) return [];
  const rows = await prisma.cloudProviderKey.findMany({
    where: { userId, apiKeyEnc: { not: null }, lastRejectedAt: null },
    select: { provider: true, modelIds: true, modelsListed: true },
  });
  return rows.map((row) => ({
    provider: row.provider === 'ANTHROPIC' ? 'anthropic' : 'openai',
    modelIds: row.modelIds,
    modelsListed: row.modelsListed,
  }));
}
