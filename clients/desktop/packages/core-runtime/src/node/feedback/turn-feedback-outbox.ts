/**
 * Single-writer daemon outbox for turn ratings that could not reach Canopy
 * Cloud (`turn_feedback_outbox`, CAN-1521 / CAN-4171 / CAN-9905).
 *
 * File: `<dataRoot>/turn-feedback-outbox.json`, format `{ version: 1, entries }`,
 * identical to Electron main's legacy file so ratings queued before cutover
 * flush seamlessly. Writes are gated by `assertStorageWriteAllowed`, staged
 * with owner-only permissions (`0600`) and replaced atomically via
 * `renameReplacing`.
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  MAX_TURN_FEEDBACK_COMMENT_LENGTH,
  isTurnFeedbackRating,
  isTurnFeedbackReason,
  type TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { CoreFeedbackQueuedRating } from '../../feedback/handlers';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import { renameReplacing } from '../rename-replacing';
import { isErrnoException } from '../type-guards';

export const TURN_FEEDBACK_OUTBOX_FILE_NAME = 'turn-feedback-outbox.json';

/** Hard cap on queued entries. Oldest are dropped first. */
export const MAX_TURN_FEEDBACK_OUTBOX_ENTRIES = 200;

/** Queued ratings older than this are dropped unsent. */
export const MAX_TURN_FEEDBACK_OUTBOX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface TurnFeedbackOutboxFile {
  readonly version: 1;
  readonly entries: readonly CoreFeedbackQueuedRating[];
}

export interface DaemonTurnFeedbackOutboxOptions {
  readonly dataRoot: string;
  /** Host operating system for Windows rename retries (`PlatformServices.os`). */
  readonly platform: string | null;
  /** Compiled storage ownership rows by default; writes refuse unless daemon owns the row. */
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly now?: () => number;
  readonly onWriteError?: (error: unknown) => void;
}

export interface DaemonTurnFeedbackOutbox {
  read(): Promise<CoreFeedbackQueuedRating[]>;
  enqueue(entry: CoreFeedbackQueuedRating): Promise<void>;
  amend(detail: {
    clientUserMessageId: string;
    accountId: string | undefined;
    reason?: TurnFeedbackReason;
    comment?: string;
  }): Promise<boolean>;
  remove(
    clientUserMessageId: string,
    accountId: string | undefined,
  ): Promise<void>;
  removeBatch(clientUserMessageIds: readonly string[]): Promise<void>;
  /** Waits for any in-flight write to settle before daemon shutdown. */
  drain(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function normalizeEntry(value: unknown): CoreFeedbackQueuedRating | null {
  if (!isRecord(value)) return null;
  const { clientUserMessageId, clientChatId, rating } = value;
  if (
    typeof clientUserMessageId !== 'string' ||
    clientUserMessageId.length === 0 ||
    typeof clientChatId !== 'string' ||
    clientChatId.length === 0 ||
    !isTurnFeedbackRating(rating)
  ) {
    return null;
  }
  const reason = isTurnFeedbackReason(value.reason) ? value.reason : undefined;
  const comment = readOptionalString(
    value.comment,
    MAX_TURN_FEEDBACK_COMMENT_LENGTH,
  );
  const accountId = readOptionalString(value.accountId, 128);
  const provider = readOptionalString(value.provider, 64);
  const model = readOptionalString(value.model, 256);
  const eventType = readOptionalString(value.eventType, 64);
  const chatMode = readOptionalString(value.chatMode, 64);
  const appVersion = readOptionalString(value.appVersion, 64);
  const workOwnerCandidate = readOptionalString(value.workOwner, 128);
  const workOwner =
    workOwnerCandidate !== undefined &&
    parseWorkspaceContext(workOwnerCandidate) !== null
      ? workOwnerCandidate
      : undefined;
  return {
    clientUserMessageId,
    clientChatId,
    rating,
    queuedAt: typeof value.queuedAt === 'number' ? value.queuedAt : 0,
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(eventType === undefined ? {} : { eventType }),
    ...(chatMode === undefined ? {} : { chatMode }),
    ...(appVersion === undefined ? {} : { appVersion }),
    ...(workOwner === undefined ? {} : { workOwner }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(reason === undefined ? {} : { reason }),
    ...(comment === undefined ? {} : { comment }),
  };
}

function sameTurn(
  a: Pick<CoreFeedbackQueuedRating, 'clientUserMessageId'>,
  b: Pick<CoreFeedbackQueuedRating, 'clientUserMessageId'>,
): boolean {
  return a.clientUserMessageId === b.clientUserMessageId;
}

/** An unbound entry or the caller's own: another account's rating waits for it. */
function callerOwns(
  entry: CoreFeedbackQueuedRating,
  accountId: string | undefined,
): boolean {
  return entry.accountId === undefined || entry.accountId === accountId;
}

function prune(
  entries: CoreFeedbackQueuedRating[],
  now: number,
): CoreFeedbackQueuedRating[] {
  const fresh = entries.filter(
    (entry) => now - entry.queuedAt <= MAX_TURN_FEEDBACK_OUTBOX_AGE_MS,
  );
  return fresh.length <= MAX_TURN_FEEDBACK_OUTBOX_ENTRIES
    ? fresh
    : fresh.slice(fresh.length - MAX_TURN_FEEDBACK_OUTBOX_ENTRIES);
}

function defaultWriteError(error: unknown): void {
  process.stderr.write(
    `[feedback-outbox] Failed to persist turn feedback outbox: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

export function createDaemonTurnFeedbackOutbox(
  options: DaemonTurnFeedbackOutboxOptions,
): DaemonTurnFeedbackOutbox {
  const filePath = join(options.dataRoot, TURN_FEEDBACK_OUTBOX_FILE_NAME);
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const now = options.now ?? ((): number => Date.now());
  const onWriteError = options.onWriteError ?? defaultWriteError;

  const readNow = async (): Promise<CoreFeedbackQueuedRating[]> => {
    try {
      const stat = await lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) return [];
      const raw = await readFile(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return [];
      return parsed.entries
        .map(normalizeEntry)
        .filter((entry): entry is CoreFeedbackQueuedRating => entry !== null);
    } catch {
      return [];
    }
  };

  let writeChain: Promise<void> = Promise.resolve();
  const enqueueWrite = (
    mutate: (
      entries: CoreFeedbackQueuedRating[],
    ) => CoreFeedbackQueuedRating[] | null,
  ): Promise<boolean> => {
    let persisted = false;
    const attempt = async (): Promise<void> => {
      assertStorageWriteAllowed('turn_feedback_outbox', 'daemon', rows);
      try {
        const existing = await lstat(filePath);
        if (existing.isSymbolicLink()) {
          throw new Error('Refusing to write turn feedback outbox symlink.');
        }
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      }
      const current = await readNow();
      const updated = mutate(current);
      if (updated === null) return;
      const next: TurnFeedbackOutboxFile = {
        version: 1,
        entries: prune(updated, now()),
      };
      const dir = dirname(filePath);
      await mkdir(dir, { recursive: true });
      const staged = join(
        dir,
        `.${TURN_FEEDBACK_OUTBOX_FILE_NAME}.${randomUUID()}.tmp`,
      );
      // Owner-only (0600): a queued entry holds the user's free-text comment in
      // plaintext until it flushes. Atomic rename ensures readers never see torn JSON.
      await writeFile(staged, JSON.stringify(next, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      try {
        await renameReplacing(staged, filePath, { platform: options.platform });
        persisted = true;
      } catch (error) {
        await unlink(staged).catch(() => undefined);
        throw error;
      }
    };
    const next = writeChain.then(attempt, attempt).catch((error: unknown) => {
      onWriteError(error);
    });
    writeChain = next;
    return next.then(() => persisted);
  };

  return {
    read: () => writeChain.then(readNow, readNow),
    enqueue: async (entry) => {
      await enqueueWrite((entries) => [
        ...entries.filter((existing) => !sameTurn(existing, entry)),
        entry,
      ]);
    },
    amend: async (detail) => {
      let amended = false;
      const persisted = await enqueueWrite((entries) => {
        const next = entries.map((entry) => {
          if (
            !sameTurn(entry, detail) ||
            !callerOwns(entry, detail.accountId)
          ) {
            return entry;
          }
          amended = true;
          const reason = isTurnFeedbackReason(detail.reason)
            ? detail.reason
            : undefined;
          const comment = readOptionalString(
            detail.comment,
            MAX_TURN_FEEDBACK_COMMENT_LENGTH,
          );
          return {
            ...entry,
            ...(reason === undefined ? {} : { reason }),
            ...(comment === undefined ? {} : { comment }),
          };
        });
        return amended ? next : null;
      });
      return amended && persisted;
    },
    remove: async (clientUserMessageId, accountId) => {
      await enqueueWrite((entries) =>
        entries.filter(
          (entry) =>
            entry.clientUserMessageId !== clientUserMessageId ||
            !callerOwns(entry, accountId),
        ),
      );
    },
    removeBatch: async (clientUserMessageIds) => {
      if (clientUserMessageIds.length === 0) return;
      const removing = new Set(clientUserMessageIds);
      await enqueueWrite((entries) =>
        entries.filter((entry) => !removing.has(entry.clientUserMessageId)),
      );
    },
    drain: () => writeChain,
  };
}
