import type { BrowserWindow } from 'electron';
import { selectRecoverableAuthFailures } from '@canopy/desktop-shared/lib/auth-failure-turn-policy';
import { readToolSignInWait } from '@canopy/protocol/auth-recovery';
import type {
  ChatStateChange,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  readAuthDependencyFailures,
  type AuthDependencyFailure,
} from '@canopy/protocol/auth-recovery';
import {
  registerDaemonChatCommitStep,
  type DaemonChatCommitStep,
} from '../canopy-runtime/daemon-chat-commits';
import {
  notifyAuthFailure,
  type AuthFailureChatTarget,
} from '../lib/auth-failure-turn-stop';
import { readCommittedChatTurns } from '../lib/committed-chat-scope';
import { logMainProcessWarn } from '../lib/main-process-logging';

const READ_AGAIN_MS = [500, 1_500, 4_000, 10_000];
const SEEN_KEPT = 1_024;

export interface DaemonToolSignInNoticesOptions {
  readonly getWindow: () => BrowserWindow | null;
  readonly readTurns?: typeof readCommittedChatTurns;
  readonly notify?: typeof notifyAuthFailure;
  readonly readAgainMs?: readonly number[];
}

function writtenMessages(
  change: ChatStateChange,
): readonly { chatId: string; message: PersistedChatMessage }[] {
  if (change.type === 'message.upserted')
    return [{ chatId: change.chatId, message: change.message }];
  return change.type === 'messages.replaced'
    ? change.messages.map((message) => ({ chatId: change.chatId, message }))
    : [];
}

function failuresOf(message: PersistedChatMessage): AuthDependencyFailure[] {
  return message.blocks.flatMap((block) => {
    if (block.type !== 'tool_result' || block.authFailure === undefined)
      return [];
    const [failure, ...failures] = readAuthDependencyFailures(block).failures;
    return failure
      ? selectRecoverableAuthFailures({
          type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
          failure,
          failures,
        })
      : [];
  });
}

export function createDaemonToolSignInNoticesStep(
  options: DaemonToolSignInNoticesOptions,
): DaemonChatCommitStep & { idle(): Promise<void> } {
  const readTurns = options.readTurns ?? readCommittedChatTurns;
  const notify = options.notify ?? notifyAuthFailure;
  const readAgainMs = options.readAgainMs ?? READ_AGAIN_MS;
  const startedAt = Date.now();
  const following = new Set<string>();
  const shown = new Set<string>();
  const working = new Set<Promise<void>>();

  const stoppedUnseen = async (
    target: AuthFailureChatTarget,
  ): Promise<string | undefined> => {
    const state = await readTurns(target);
    for (const attempt of state?.launchAttempts ?? []) {
      const wait = readToolSignInWait(attempt.stopRequestId);
      if (
        attempt.chatId === target.chatId &&
        wait?.resume === 'background' &&
        wait.stoppedAt >= startedAt &&
        !shown.has(attempt.attemptRef)
      )
        return attempt.attemptRef;
    }
    return undefined;
  };
  const follow = async (
    target: AuthFailureChatTarget,
    failures: readonly AuthDependencyFailure[],
  ): Promise<void> => {
    for (const delay of readAgainMs) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay).unref?.();
      });
      const attemptRef = await stoppedUnseen(target);
      if (attemptRef === undefined) continue;
      shown.add(attemptRef);
      for (const oldest of shown) {
        if (shown.size <= SEEN_KEPT) break;
        shown.delete(oldest);
      }
      await notify(target, failures, options.getWindow);
      return;
    }
  };

  return {
    name: 'tool sign-in notices',
    onCommit: ({ workspaceId, worktreeId, event }): void => {
      for (const change of event.changes)
        for (const { chatId, message } of writtenMessages(change)) {
          const failures = failuresOf(message);
          const key = JSON.stringify([workspaceId, worktreeId, chatId]);
          if (failures.length === 0 || following.has(key)) continue;
          following.add(key);
          const work = follow(
            { projectId: workspaceId, worktreeId, chatId },
            failures,
          )
            .catch((error: unknown) =>
              logMainProcessWarn(
                'A connection notice for a stopped chat failed',
                error,
              ),
            )
            .finally(() => {
              following.delete(key);
              working.delete(work);
            });
          working.add(work);
        }
    },
    idle: async (): Promise<void> => {
      while (working.size > 0) await Promise.all([...working]);
    },
  };
}

export function registerDaemonToolSignInNotices(
  options: DaemonToolSignInNoticesOptions,
): () => void {
  return registerDaemonChatCommitStep(
    createDaemonToolSignInNoticesStep(options),
  );
}
