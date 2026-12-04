import {
  isTryItContinuation,
  TRY_IT_AUTH_INTENT_TTL_MS,
  type TryItContinuation,
  type TryItContinuationReceipt,
} from '@canopy/protocol/try-it/continuation';
import type { GuestDraftSnapshot } from '@/lib/guest-draft-store';

/**
 * Guest Try it continuations on the web (CAN-4396): one record per source
 * cloud chat, keyed by its Core external id, written before the guest leaves
 * for sign-in and retired only after an authoritative receipt.
 *
 * The record is recovery metadata, never an authorization grant. Only the tab
 * holding a fresh auth intent for the same request may bind a destination
 * account, and every update matches the stable continuation request id, so a
 * replaced record is never overwritten by an older runner.
 */

export interface WebTryItContinuationHost {
  /** Pre-minted, so a replacement chat is created at most once. */
  recreateChatId: string;
  handoff?: 'preparing' | 'staged';
  modelId?: string;
}

export type WebTryItContinuation = TryItContinuation<WebTryItContinuationHost>;

const STORAGE_PREFIX = 'portal:try-it-continuation:';
const AUTH_INTENT_KEY = 'portal:try-it-auth-intent';
const CHANGE_EVENT = 'canopy:try-it-continuation-change';

export function tryItContinuationStorageKey(chatExternalId: string): string {
  return `${STORAGE_PREFIX}${chatExternalId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWebHost(value: unknown): value is WebTryItContinuationHost {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) =>
      ['recreateChatId', 'handoff', 'modelId'].includes(key),
    ) &&
    typeof value.recreateChatId === 'string' &&
    value.recreateChatId.trim().length > 0 &&
    value.recreateChatId.length <= 256 &&
    (value.handoff === undefined ||
      value.handoff === 'preparing' ||
      value.handoff === 'staged') &&
    (value.modelId === undefined || validId(value.modelId))
  );
}

function isWebContinuation(
  value: unknown,
  nowMs: number,
): value is WebTryItContinuation {
  return (
    isTryItContinuation<WebTryItContinuationHost>(value, {
      nowMs,
      isHost: isWebHost,
    }) && value.host !== undefined
  );
}

function parse(raw: string | null, nowMs: number): WebTryItContinuation | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return isWebContinuation(value, nowMs) ? value : null;
}

function local(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function session(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function publish(chatExternalId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(CHANGE_EVENT, { detail: { chatExternalId } }),
  );
}

/** The live record for this source chat, or `null` (missing, malformed, expired). */
export function readTryItContinuation(
  chatExternalId: string,
  nowMs = Date.now(),
): WebTryItContinuation | null {
  let raw: string | null = null;
  try {
    raw = local()?.getItem(tryItContinuationStorageKey(chatExternalId)) ?? null;
  } catch {
    return null;
  }
  const record = parse(raw, nowMs);
  return record?.sourceChatId === chatExternalId ? record : null;
}

/** Writes the record under its source chat; `false` when storage refused it. */
export function writeTryItContinuation(record: WebTryItContinuation): boolean {
  const target = local();
  if (!target || !isWebContinuation(record, Date.now())) return false;
  try {
    target.setItem(
      tryItContinuationStorageKey(record.sourceChatId),
      JSON.stringify(record),
    );
  } catch {
    return false;
  }
  publish(record.sourceChatId);
  return true;
}

/**
 * Applies `change` to the record only while it still carries `requestId`.
 * Returns the stored result, or `null` when the record was replaced, the
 * result is invalid, or storage refused the write.
 */
export function updateTryItContinuation(
  chatExternalId: string,
  requestId: string,
  change: (record: WebTryItContinuation) => WebTryItContinuation,
): WebTryItContinuation | null {
  const current = readTryItContinuation(chatExternalId);
  if (!current || current.requestId !== requestId) return null;
  const next = change(current);
  if (next === current) return current;
  if (
    next.requestId !== requestId ||
    next.sourceChatId !== chatExternalId ||
    !writeTryItContinuation(next)
  )
    return null;
  return next;
}

/** Marks a run that threw before settling as send-failed; a completed handoff stays. */
export function markTryItSendFailed(chatExternalId: string): void {
  const record = readTryItContinuation(chatExternalId);
  if (record)
    updateTryItContinuation(chatExternalId, record.requestId, (current) =>
      current.status === 'completed'
        ? current
        : { ...current, status: 'failed', failure: 'send-failed' },
    );
}

/** Retires the record for `requestId`; a replaced record is left alone. */
export function clearTryItContinuation(
  chatExternalId: string,
  requestId: string,
): void {
  const current = readTryItContinuation(chatExternalId);
  if (current && current.requestId !== requestId) return;
  try {
    local()?.removeItem(tryItContinuationStorageKey(chatExternalId));
  } catch {
    return;
  }
  publish(chatExternalId);
}

/**
 * Every live record a runner may still act on: pending, sending (possibly
 * accepted before a reload) and failed. `setup-required` stays readable for
 * the setup slice but is not listed here; `completed` is history.
 */
export function listRecoverableTryItContinuations(
  nowMs = Date.now(),
): WebTryItContinuation[] {
  const target = local();
  if (!target) return [];
  const records: WebTryItContinuation[] = [];
  try {
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key?.startsWith(STORAGE_PREFIX)) continue;
      const record = parse(target.getItem(key), nowMs);
      if (
        record &&
        tryItContinuationStorageKey(record.sourceChatId) === key &&
        (record.status === 'pending' ||
          record.status === 'sending' ||
          record.status === 'failed')
      )
        records.push(record);
    }
  } catch {
    return [];
  }
  return records;
}

/**
 * Every stored continuation entry as one comparable string, for
 * `useSyncExternalStore`: it changes exactly when a record does.
 */
export function readTryItContinuationSnapshot(): string {
  const target = local();
  if (!target) return '[]';
  const entries: [string, string][] = [];
  try {
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key?.startsWith(STORAGE_PREFIX)) continue;
      entries.push([key, target.getItem(key) ?? '']);
    }
  } catch {
    return '[]';
  }
  return JSON.stringify(
    entries.sort(([left], [right]) => left.localeCompare(right)),
  );
}

/** The live records in a {@link readTryItContinuationSnapshot}, by source chat. */
export function parseTryItContinuationSnapshot(
  snapshot: string,
  nowMs = Date.now(),
): ReadonlyMap<string, WebTryItContinuation> {
  const records = new Map<string, WebTryItContinuation>();
  let entries: unknown;
  try {
    entries = JSON.parse(snapshot);
  } catch {
    return records;
  }
  if (!Array.isArray(entries)) return records;
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const raw: unknown = entry[1];
    const record = parse(typeof raw === 'string' ? raw : null, nowMs);
    if (record && tryItContinuationStorageKey(record.sourceChatId) === entry[0])
      records.set(record.sourceChatId, record);
  }
  return records;
}

/** The record without a failure cause, for a transition out of `failed`. */
export function withoutTryItFailure(
  record: WebTryItContinuation,
): WebTryItContinuation {
  const next = { ...record };
  delete next.failure;
  return next;
}

/**
 * Whether `draft` is this record's replacement handoff for `accountKey`: a
 * New Task draft for the same request, pre-minted chat and source chat.
 * A matching request ID alone never proves ownership.
 */
export function isTryItHandoffDraft(
  record: WebTryItContinuation,
  draft: GuestDraftSnapshot | null,
  accountKey: string | undefined,
): boolean {
  const launch = draft?.tryItLaunch;
  return (
    accountKey !== undefined &&
    draft?.target.kind === 'new-task' &&
    launch?.accountKey === accountKey &&
    launch.requestId === record.requestId &&
    launch.chatId === record.host?.recreateChatId &&
    launch.continuationSourceChatId === record.sourceChatId
  );
}

/**
 * A staged replacement whose first send New Task owns: the record is bound to
 * this account and its matching draft is still in the composer slot.
 */
export function ownsStagedTryItDraft(
  record: WebTryItContinuation,
  draft: GuestDraftSnapshot | null,
  accountKey: string | undefined,
): boolean {
  return (
    record.host?.handoff === 'staged' &&
    record.status !== 'completed' &&
    record.destinationAccountKey === accountKey &&
    record.destinationChatId === record.host.recreateChatId &&
    isTryItHandoffDraft(record, draft, accountKey)
  );
}

/** Call only for a canonical POST/transcript acceptance, never an optimistic row. */
export function settleTryItContinuationReceipt(
  receipt: TryItContinuationReceipt,
): void {
  for (const record of parseTryItContinuationSnapshot(
    readTryItContinuationSnapshot(),
  ).values()) {
    if (
      record.requestId !== receipt.requestId ||
      record.destinationAccountKey !== receipt.accountKey ||
      (record.destinationChatId ?? record.sourceChatId) !== receipt.chatId ||
      record.status === 'completed'
    )
      continue;
    updateTryItContinuation(
      record.sourceChatId,
      record.requestId,
      (current) => ({
        ...withoutTryItFailure(current),
        status: 'completed',
        receipt,
      }),
    );
  }
}

export function failTryItContinuationReceipt(
  receipt: TryItContinuationReceipt,
  uncertain = true,
): void {
  for (const record of parseTryItContinuationSnapshot(
    readTryItContinuationSnapshot(),
  ).values()) {
    if (
      record.requestId !== receipt.requestId ||
      record.destinationAccountKey !== receipt.accountKey ||
      (record.destinationChatId ?? record.sourceChatId) !== receipt.chatId ||
      (record.status !== 'sending' &&
        !(
          record.status === 'failed' &&
          record.failure === 'acceptance-uncertain'
        ))
    )
      continue;
    updateTryItContinuation(record.sourceChatId, record.requestId, (current) =>
      current.status === 'completed'
        ? current
        : {
            ...current,
            status: 'failed',
            failure: uncertain ? 'acceptance-uncertain' : 'send-failed',
          },
    );
  }
}

/**
 * Whether `record` is still the reconciliation owner a definitive refusal of
 * `receipt` may retire: an in-flight or failed send. Status alone is never the
 * evidence; the caller must hold a definitive non-acceptance for this request.
 */
function retirableFor(
  record: WebTryItContinuation,
  receipt: TryItContinuationReceipt,
): boolean {
  return (
    record.requestId === receipt.requestId &&
    record.destinationAccountKey === receipt.accountKey &&
    (record.destinationChatId ?? record.sourceChatId) === receipt.chatId &&
    (record.status === 'sending' ||
      (record.status === 'failed' &&
        (record.failure === 'send-failed' ||
          record.failure === 'acceptance-uncertain')))
  );
}

/**
 * Hands a definitively refused send to the host's own recovery row. Call only
 * after that row holds the prompt; `true` when a matching record was removed.
 */
export function retireTryItContinuationReceipt(
  receipt: TryItContinuationReceipt,
): boolean {
  let retired = false;
  for (const record of parseTryItContinuationSnapshot(
    readTryItContinuationSnapshot(),
  ).values()) {
    if (!retirableFor(record, receipt)) continue;
    clearTryItContinuation(record.sourceChatId, record.requestId);
    if (readTryItContinuation(record.sourceChatId) === null) retired = true;
  }
  return retired;
}

/**
 * Calls `listener` with the changed source chat id after a write in this
 * document or another tab. `null` means another tab cleared storage.
 */
export function subscribeTryItContinuations(
  listener: (chatExternalId: string | null) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onLocal = (event: Event): void => {
    const detail: unknown = event instanceof CustomEvent ? event.detail : null;
    if (isRecord(detail) && typeof detail.chatExternalId === 'string')
      listener(detail.chatExternalId);
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null) listener(null);
    else if (event.key.startsWith(STORAGE_PREFIX))
      listener(event.key.slice(STORAGE_PREFIX.length));
  };
  window.addEventListener(CHANGE_EVENT, onLocal);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onLocal);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * This tab's evidence that it sent a guest to sign in for one continuation.
 * Session-scoped, so another tab can neither bind nor recreate this record.
 */
export interface TryItAuthIntent {
  chatExternalId: string;
  requestId: string;
  sourceAccountKey: string;
  armedAtMs: number;
  newTab?: boolean;
  departed?: boolean;
}

function parseIntent(
  raw: string | null,
  nowMs: number,
): TryItAuthIntent | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !validId(value.chatExternalId) ||
    !validId(value.requestId) ||
    !validId(value.sourceAccountKey) ||
    (value.newTab !== undefined && typeof value.newTab !== 'boolean') ||
    (value.departed !== undefined && typeof value.departed !== 'boolean') ||
    typeof value.armedAtMs !== 'number' ||
    !Number.isFinite(value.armedAtMs) ||
    value.armedAtMs > nowMs ||
    nowMs - value.armedAtMs >= TRY_IT_AUTH_INTENT_TTL_MS
  )
    return null;
  return {
    chatExternalId: value.chatExternalId,
    requestId: value.requestId,
    sourceAccountKey: value.sourceAccountKey,
    armedAtMs: value.armedAtMs,
    ...(value.newTab === undefined ? {} : { newTab: value.newTab }),
    ...(value.departed === undefined ? {} : { departed: value.departed }),
  };
}

/** Records this tab's sign-in attempt; `false` when storage refused it. */
export function armTryItAuthIntent(
  intent: Omit<TryItAuthIntent, 'armedAtMs'>,
): boolean {
  if (
    !validId(intent.chatExternalId) ||
    !validId(intent.requestId) ||
    !validId(intent.sourceAccountKey)
  )
    return false;
  const target = session();
  if (!target) return false;
  try {
    target.setItem(
      AUTH_INTENT_KEY,
      JSON.stringify({ ...intent, armedAtMs: Date.now() }),
    );
    return true;
  } catch {
    return false;
  }
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** A page lifecycle signal, distinct from merely remaining a guest or reloading. */
export function markTryItAuthDeparture(): void {
  const intent = peekTryItAuthIntent();
  if (!intent || intent.newTab) return;
  try {
    session()?.setItem(
      AUTH_INTENT_KEY,
      JSON.stringify({ ...intent, departed: true }),
    );
  } catch {
    /* Failed lifecycle persistence never authorizes a continuation. */
  }
}

/** Reads the intent without consuming it; checks must never spend it. */
export function peekTryItAuthIntent(
  nowMs = Date.now(),
): TryItAuthIntent | null {
  try {
    return parseIntent(session()?.getItem(AUTH_INTENT_KEY) ?? null, nowMs);
  } catch {
    return null;
  }
}

/** Spends the intent for `requestId` once its handoff is durable. */
export function consumeTryItAuthIntent(requestId: string): void {
  const target = session();
  if (!target) return;
  try {
    const raw = target.getItem(AUTH_INTENT_KEY);
    let value: unknown = null;
    try {
      value = raw ? JSON.parse(raw) : null;
    } catch {
      value = null;
    }
    if (isRecord(value) && value.requestId !== requestId) return;
    target.removeItem(AUTH_INTENT_KEY);
  } catch {
    // An unremovable intent expires on its own.
  }
}
