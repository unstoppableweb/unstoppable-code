/*
 * A cloud chat's sandbox state (CAN-6766): asleep, waking, ready or unknown,
 * as `core.chat.snapshot.get` and the `sandbox.changed` chat event report it.
 *
 * Core pushes nothing about a sandbox, so the web core keeps the state itself,
 * from two inputs:
 *
 * - Core's sandbox record, read without waking it: when a snapshot is read
 *   (cached briefly per sandbox), and every few seconds while it says the
 *   sandbox is starting.
 * - Its own observations: a wake it starts, a not-awake refusal, a Core call
 *   that succeeded, and a turn reported running.
 *
 * The state is stored on every live chat of the sandbox
 * (`cloud_chats.sandbox_state`), so the chat feed trigger carries a change to
 * every instance's event stream. Each write is one statement per sandbox; it
 * applies only to chats whose stored observation is older, and it never
 * touches `updated_at` or any column that orders or marks a chat unread.
 */
import type { CoreChatSandbox } from '@canopy/protocol/canopy-core';
import type { CloudCoreSandboxDetail } from '@/lib/cloud/core-wire';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma, type CloudChatSandboxState } from '../../../generated/client';

const log = loggerFor('web-core-chat-sandbox-state');

export type ChatSandboxState = CoreChatSandbox['state'];

/** The sandbox an observation is about, and the project whose chats use it. */
export interface ChatSandboxTarget {
  readonly accountId: string;
  /** The project's external id; a sandbox serves chats of one project only. */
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

/** A stored state as the protocol reports it; null (never written) is unknown. */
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

/**
 * Core's sandbox record as a state. FAILED, DELETING, DELETED and any status
 * Core adds later are unknown: failed and lost sandboxes keep their own
 * surfaces (Try again, and the worktree banner's Rebuild). A READY record
 * whose session deadline has passed is asleep: the runner's session ended
 * while the record still says READY (CAN-6654).
 */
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

/**
 * A not-awake refusal as a state. `SANDBOX_NOT_READY` answers for a starting
 * sandbox as well as a stopped one, so it says nothing on its own:
 * `read_record` asks for the record to be read instead. Null: the code is not
 * about the sandbox.
 */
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

/** The chat facts a target is resolved from. */
export interface ChatSandboxTargetChat {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly workspaceCoreSandboxId: string | null;
  readonly worktree?: { readonly coreSandboxId: string | null } | null;
}

/**
 * The sandbox a chat runs on now: its worktree's for a repository chat, its
 * project's for a Cowork chat. Null before the sandbox exists.
 */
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

/**
 * Records one observation of the sandbox on every live chat that uses it now,
 * in one statement. A chat applies it only when its stored observation is
 * older (compare-and-set on `sandbox_state_at`), so an observation that
 * arrives after a newer one is dropped. The same state seen again still
 * moves the timestamp, or an older observation could pass it; the feed
 * trigger records only a changed state, so that write sends nothing. Only
 * `sandbox_state` and `sandbox_state_at` are written: raw SQL keeps Prisma's
 * `@updatedAt` from moving `updated_at`, and no ordering, unread or activity
 * column changes.
 * Returns how many chats changed.
 */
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

/** Records an observation; a failed write is logged, never the caller's failure. */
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

/** Reads Core's sandbox record without waking it; the facade is injectable for tests. */
export type ReadSandboxRecord = (
  accountId: string,
  sandboxId: string,
) => Promise<Pick<CloudCoreSandboxDetail, 'status' | 'expiresAt'>>;

const readRecordFromCore: ReadSandboxRecord = async (accountId, sandboxId) => {
  const { getCoreFacade } = await import('@/lib/agentic-core/core-facade');
  return getCoreFacade().getSandbox(accountId, sandboxId);
};

/** A record read is reused for this long per sandbox on one instance. */
const RECORD_CACHE_MS = 5_000;
/** While the record says the sandbox is starting, it is read again this often. */
const POLL_MS = 3_000;
/** A sandbox that is still starting after this long is left to the next read. */
const POLL_LIMIT_MS = 5 * 60_000;

const recentReads = new Map<
  string,
  { readonly at: number; readonly state: Promise<ChatSandboxState | null> }
>();
const polling = new Set<string>();

/**
 * Reads the sandbox's record and records it, stamped with the time the read
 * started, so an observation made while the read was in flight wins. Null
 * when the record cannot be read: the stored state stands.
 */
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
  // Bounded: entries past their window are dropped as new reads arrive.
  for (const [sandboxId, entry] of recentReads)
    if (startedAt.getTime() - entry.at >= RECORD_CACHE_MS)
      recentReads.delete(sandboxId);
  return state;
}

/** Reads the record every few seconds until the sandbox is no longer starting. */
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

/**
 * Observes one Core call on the sandbox: a call that may wake it marks it
 * waking first; a success marks it ready; a not-awake refusal marks it as
 * its code says, or has the record read when the code alone cannot tell.
 * The call's own result or error is returned unchanged.
 */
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

/** Test seam: forgets cached record reads and running polls. */
export function resetChatSandboxStateForTests(): void {
  recentReads.clear();
  polling.clear();
}

/**
 * The chat's sandbox for `core.chat.snapshot.get`: the record is read first
 * (cached briefly), then the chat's stored state, which every instance's
 * observations share. A chat whose sandbox does not exist yet is unknown.
 */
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
