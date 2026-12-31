import type { CoreChatSandbox } from '@canopy/protocol/canopy-core';
import type { CloudCoreSandboxDetail } from '@/lib/cloud/core-wire';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma, type CloudChatSandboxState } from '../../../generated/client';

const log = loggerFor('web-core-chat-sandbox-state');

export type ChatSandboxState = CoreChatSandbox['state'];

export interface ChatSandboxTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly sandboxId: string;
}

const STORED: Readonly<Record<ChatSandboxState, CloudChatSandboxState>> = {
  asleep: 'ASLEEP',
  waking: 'WAKING',
  ready: 'READY',
  unknown: 'UNKNOWN',
};

const FROM_STORED: Readonly<Record<CloudChatSandboxState, ChatSandboxState>> = {
  ASLEEP: 'asleep',
  WAKING: 'waking',
  READY: 'ready',
  UNKNOWN: 'unknown',
};

export function chatSandboxStateFromStored(
  stored: CloudChatSandboxState | null,
): ChatSandboxState {
  return stored === null ? 'unknown' : FROM_STORED[stored];
}

const FROM_CORE_STATUS: ReadonlyMap<string, ChatSandboxState> = new Map([
  ['READY', 'ready'],
  ['PENDING', 'waking'],
  ['MATERIALIZING', 'waking'],
  ['STARTING', 'waking'],
  ['STOPPING', 'asleep'],
  ['STOPPED', 'asleep'],
]);

export function sandboxStateFromCoreRecord(
  record: Pick<CloudCoreSandboxDetail, 'status' | 'expiresAt'>,
  now: Date,
): ChatSandboxState {
  const state = FROM_CORE_STATUS.get(record.status) ?? 'unknown';
  if (state === 'ready' && record.expiresAt !== null) {
    const deadline = Date.parse(record.expiresAt);
    if (Number.isFinite(deadline) && deadline <= now.getTime()) return 'asleep';
  }
  return state;
}

export function sandboxStateFromRefusal(
  code: unknown,
): ChatSandboxState | 'read_record' | null {
  switch (code) {
    case 'SANDBOX_STOPPING':
    case 'SANDBOX_SESSION_EXPIRED':
      return 'asleep';
    case 'SANDBOX_MATERIALIZATION_FAILED':
      return 'unknown';
    case 'SANDBOX_NOT_READY':
      return 'read_record';
    default:
      return null;
  }
}

export interface ChatSandboxTargetChat {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspaceCoreSandboxId: string | null;
  readonly worktree?: { readonly coreSandboxId: string | null } | null;
}

export function chatSandboxTarget(
  chat: ChatSandboxTargetChat,
): ChatSandboxTarget | null {
  const worktree = chat.worktree ?? null;
  const sandboxId =
    worktree === null ? chat.workspaceCoreSandboxId : worktree.coreSandboxId;
  return sandboxId === null || sandboxId === ''
    ? null
    : {
        accountId: chat.accountId,
        workspaceId: chat.workspaceId,
        sandboxId,
      };
}

export async function recordChatSandboxState(
  target: ChatSandboxTarget,
  state: ChatSandboxState,
  observedAt: Date,
  db: Pick<typeof prisma, '$executeRaw'> = prisma,
): Promise<number> {
  const stored = STORED[state];
  return db.$executeRaw(Prisma.sql`
    UPDATE "cloud_chats" AS chat
    SET "sandbox_state" = CAST(${stored} AS "CloudChatSandboxState"),
        "sandbox_state_at" = ${observedAt}
    FROM "cloud_workspaces" AS workspace
    WHERE workspace."external_id" = CAST(${target.workspaceId} AS UUID)
      AND chat."workspace_id" = workspace."id"
      AND chat."provisioning_state" = 'READY'
      AND chat."archived_at" IS NULL
      AND chat."purged_at" IS NULL
      AND (
        (chat."cloud_worktree_id" IS NULL
          AND workspace."core_sandbox_id" = ${target.sandboxId})
        OR EXISTS (
          SELECT 1 FROM "cloud_worktrees" AS worktree
          WHERE worktree."id" = chat."cloud_worktree_id"
            AND worktree."core_sandbox_id" = ${target.sandboxId}
        )
      )
      AND (chat."sandbox_state_at" IS NULL
        OR chat."sandbox_state_at" < ${observedAt})
  `);
}

export async function observeChatSandbox(
  target: ChatSandboxTarget | null,
  state: ChatSandboxState,
  observedAt: Date = new Date(),
): Promise<void> {
  if (target === null) return;
  try {
    await recordChatSandboxState(target, state, observedAt);
  } catch (error) {
    log.warn('sandbox state write failed', {
      sandboxId: target.sandboxId,
      state,
      error,
    });
  }
}

export type ReadSandboxRecord = (
  accountId: string,
  sandboxId: string,
) => Promise<Pick<CloudCoreSandboxDetail, 'status' | 'expiresAt'>>;

const readRecordFromCore: ReadSandboxRecord = async (accountId, sandboxId) => {
  const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
  return getCoreFacade().getSandbox(accountId, sandboxId);
};

const RECORD_CACHE_MS = 5_000;
const POLL_MS = 3_000;
const POLL_LIMIT_MS = 5 * 60_000;

const recentReads = new Map<
  string,
  { readonly at: number; readonly state: Promise<ChatSandboxState | null> }
>();
const polling = new Set<string>();

export function refreshChatSandboxFromCore(
  target: ChatSandboxTarget,
  options: {
    readonly read?: ReadSandboxRecord;
    readonly now?: () => Date;
  } = {},
): Promise<ChatSandboxState | null> {
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const cached = recentReads.get(target.sandboxId);
  if (cached && startedAt.getTime() - cached.at < RECORD_CACHE_MS)
    return cached.state;
  const state = (async () => {
    try {
      const record = await (options.read ?? readRecordFromCore)(
        target.accountId,
        target.sandboxId,
      );
      const observed = sandboxStateFromCoreRecord(record, now());
      await recordChatSandboxState(target, observed, startedAt);
      if (observed === 'waking') pollWhileWaking(target, options);
      return observed;
    } catch (error) {
      log.warn('sandbox record read failed', {
        sandboxId: target.sandboxId,
        error,
      });
      return null;
    }
  })();
  recentReads.set(target.sandboxId, { at: startedAt.getTime(), state });
  for (const [sandboxId, entry] of recentReads)
    if (startedAt.getTime() - entry.at >= RECORD_CACHE_MS)
      recentReads.delete(sandboxId);
  return state;
}

function pollWhileWaking(
  target: ChatSandboxTarget,
  options: { readonly read?: ReadSandboxRecord; readonly now?: () => Date },
): void {
  if (polling.has(target.sandboxId)) return;
  polling.add(target.sandboxId);
  const until = Date.now() + POLL_LIMIT_MS;
  const tick = (): void => {
    const timer = setTimeout(() => {
      void refreshChatSandboxFromCore(target, options).then((state) => {
        if (state === 'waking' && Date.now() < until) tick();
        else polling.delete(target.sandboxId);
      });
    }, POLL_MS);
    timer.unref?.();
  };
  tick();
}

export async function observeSandboxCall<T>(
  target: ChatSandboxTarget | null,
  wakes: boolean,
  run: () => Promise<T>,
  refusalCode: (result: T) => unknown = () => undefined,
): Promise<T> {
  if (target === null) return run();
  if (wakes) await observeChatSandbox(target, 'waking');
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await observeRefusal(target, errorCode(error));
    throw error;
  }
  const code = refusalCode(result);
  if (code === undefined) await observeChatSandbox(target, 'ready');
  else await observeRefusal(target, code);
  return result;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

async function observeRefusal(
  target: ChatSandboxTarget,
  code: unknown,
): Promise<void> {
  const state = sandboxStateFromRefusal(code);
  if (state === null) return;
  if (state === 'read_record') await refreshChatSandboxFromCore(target);
  else await observeChatSandbox(target, state);
}

export function resetChatSandboxStateForTests(): void {
  recentReads.clear();
  polling.clear();
}

export async function chatSnapshotSandbox(
  chat: ChatSandboxTargetChat & { readonly chatId: string },
): Promise<CoreChatSandbox> {
  const target = chatSandboxTarget(chat);
  if (target === null) return { state: 'unknown' };
  await refreshChatSandboxFromCore(target);
  try {
    const row = await prisma.cloudChat.findUnique({
      where: { externalId: chat.chatId },
      select: { sandboxState: true },
    });
    return { state: chatSandboxStateFromStored(row?.sandboxState ?? null) };
  } catch (error) {
    log.warn('sandbox state read failed', { chatId: chat.chatId, error });
    return { state: 'unknown' };
  }
}
