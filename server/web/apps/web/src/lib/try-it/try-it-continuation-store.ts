import {
  isTryItContinuation,
  type TryItContinuation,
  type TryItContinuationReceipt,
} from '@canopy/protocol/try-it/continuation';
import type { GuestDraftSnapshot } from '@/lib/guest-draft-store';

export interface WebTryItContinuationHost {
  recreateChatId: string;
  handoff?: 'preparing' | 'staged';
  modelId?: string;
}

export type WebTryItContinuation = TryItContinuation<WebTryItContinuationHost>;

const STORAGE_PREFIX = 'portal:try-it-continuation:';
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

function publish(chatExternalId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(CHANGE_EVENT, { detail: { chatExternalId } }),
  );
}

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

export function markTryItSendFailed(chatExternalId: string): void {
  const record = readTryItContinuation(chatExternalId);
  if (record)
    updateTryItContinuation(chatExternalId, record.requestId, (current) =>
      current.status === 'completed'
        ? current
        : { ...current, status: 'failed', failure: 'send-failed' },
    );
}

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

export function withoutTryItFailure(
  record: WebTryItContinuation,
): WebTryItContinuation {
  const next = { ...record };
  delete next.failure;
  return next;
}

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

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}
