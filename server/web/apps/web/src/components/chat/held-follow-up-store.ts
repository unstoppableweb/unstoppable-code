import type { RemoteControlChatSendPayload } from '@canopy/protocol/remote-control/shell';

export type HeldFollowUpPayload = RemoteControlChatSendPayload & {
  readonly retryTryItContinuation?: true;
};

export type HeldFollowUpRefusalCode =
  | 'insufficient_credits'
  | 'model_policy_blocked';

export interface HeldFollowUp {
  readonly accountKey: string;
  readonly chatId: string;
  readonly requestId: string;
  readonly payload: HeldFollowUpPayload;
  readonly refusalCode?: HeldFollowUpRefusalCode;
}

const STORAGE_PREFIX = 'portal:held-follow-up:';
const STRING_FIELDS = [
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'text',
  'model',
] as const;
const EMPTY_LIST_FIELDS = [
  'fileReferences',
  'cloudAttachments',
  'attachmentPaths',
] as const;
const FLAG_FIELDS = ['retryTryItContinuation'] as const;

function storageKey(accountKey: string, requestId: string): string {
  return `${STORAGE_PREFIX}${accountKey}:${requestId}`;
}

function local(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function restorable(value: unknown): HeldFollowUpPayload | null {
  if (!isRecord(value)) return null;
  const allowed = new Set<string>([
    ...STRING_FIELDS,
    ...EMPTY_LIST_FIELDS,
    ...FLAG_FIELDS,
  ]);
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (!allowed.has(key)) return null;
  }
  for (const key of EMPTY_LIST_FIELDS) {
    const field = value[key];
    if (field !== undefined && (!Array.isArray(field) || field.length > 0))
      return null;
  }
  const {
    projectId,
    worktreeId,
    chatId,
    userMessageId,
    text,
    model,
    retryTryItContinuation,
  } = value;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    typeof text !== 'string' ||
    text.trim().length === 0 ||
    (userMessageId !== undefined && typeof userMessageId !== 'string') ||
    (model !== undefined && typeof model !== 'string') ||
    (retryTryItContinuation !== undefined &&
      typeof retryTryItContinuation !== 'boolean')
  )
    return null;
  return {
    projectId,
    worktreeId,
    chatId,
    ...(userMessageId === undefined ? {} : { userMessageId }),
    text,
    ...(model === undefined ? {} : { model }),
    ...(retryTryItContinuation === true
      ? { retryTryItContinuation: true }
      : {}),
  };
}

export function saveHeldFollowUp(row: {
  readonly accountKey: string;
  readonly chatId: string;
  readonly requestId: string;
  readonly payload: object;
  readonly refusalCode?: HeldFollowUpRefusalCode;
}): boolean {
  const payload = restorable(row.payload);
  const target = local();
  if (payload === null || target === null || payload.chatId !== row.chatId)
    return false;
  try {
    target.setItem(
      storageKey(row.accountKey, row.requestId),
      JSON.stringify({
        version: 1,
        accountKey: row.accountKey,
        chatId: row.chatId,
        requestId: row.requestId,
        payload,
        ...(row.refusalCode === undefined
          ? {}
          : { refusalCode: row.refusalCode }),
      }),
    );
  } catch {
    return false;
  }
  return true;
}

export function forgetHeldFollowUp(
  accountKey: string,
  requestId: string,
): void {
  try {
    local()?.removeItem(storageKey(accountKey, requestId));
  } catch {}
}

export function listHeldFollowUps(accountKey: string): HeldFollowUp[] {
  const target = local();
  if (!target) return [];
  const rows: HeldFollowUp[] = [];
  try {
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (!key?.startsWith(`${STORAGE_PREFIX}${accountKey}:`)) continue;
      let value: unknown;
      try {
        value = JSON.parse(target.getItem(key) ?? '');
      } catch {
        continue;
      }
      if (
        !isRecord(value) ||
        value.version !== 1 ||
        value.accountKey !== accountKey ||
        typeof value.chatId !== 'string' ||
        typeof value.requestId !== 'string' ||
        key !== storageKey(accountKey, value.requestId)
      )
        continue;
      const payload = restorable(value.payload);
      if (payload === null || payload.chatId !== value.chatId) continue;
      rows.push({
        accountKey,
        chatId: value.chatId,
        requestId: value.requestId,
        payload,
        ...(value.refusalCode === 'insufficient_credits' ||
        value.refusalCode === 'model_policy_blocked'
          ? { refusalCode: value.refusalCode }
          : {}),
      });
    }
  } catch {
    return [];
  }
  return rows;
}
