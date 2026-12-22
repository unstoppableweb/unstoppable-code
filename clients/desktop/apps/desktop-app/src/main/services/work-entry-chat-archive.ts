import { logMainProcessWarn } from '../lib/main-process-logging';
import { revokeScopeChatSecrets } from '../agent-secrets/lifecycle';
import {
  createChatScopeRoute,
  type ArchiveChatCapture,
} from '../canopy-runtime/daemon-chat-scope-route';
import type { ChatScopeKey } from './chat-state-contracts';

export interface WorkEntryChatArchive {
  runWithScopeDeletionLifecycle<T>(run: () => Promise<T>): Promise<T>;
  runWithScopeDeletion(run: () => Promise<void>): Promise<void>;
  publish(run: (capture?: ArchiveChatCapture) => Promise<void>): Promise<void>;
  readonly wiped: boolean;
}

/**
 * Select once per retirement. When the daemon hosts chats there is no
 * ChatStateService in main. Only this cleanup can publish a capture and
 * wipe it on the same storage fence. Other fenced cleanups stay refused.
 */
export function workEntryChatArchive(
  scope: ChatScopeKey,
  local: () => {
    runWithScopeDeletionLifecycle<T>(
      scope: ChatScopeKey,
      run: () => Promise<T>,
    ): Promise<T>;
    runWithScopeDeletion(
      scope: ChatScopeKey,
      run: () => Promise<void>,
    ): Promise<void>;
  },
): WorkEntryChatArchive {
  const route = createChatScopeRoute();
  if (!route.isDaemon(scope)) {
    const service = local();
    return {
      runWithScopeDeletionLifecycle: (run) =>
        service.runWithScopeDeletionLifecycle(scope, run),
      runWithScopeDeletion: (run) => service.runWithScopeDeletion(scope, run),
      publish: (run) => run(),
      wiped: false,
    };
  }
  let wiped = false;
  return {
    // A retirement can revalidate to a no-op. Release its queue unchanged
    // unless a wipe actually committed.
    async runWithScopeDeletionLifecycle<T>(run: () => Promise<T>): Promise<T> {
      let committed: { value: T } | undefined;
      try {
        return await route.withFence(
          scope,
          'service',
          async () => {
            const value = await run();
            // Both callers finish removing the row before returning. A failure
            // in run itself, including row removal, must still propagate.
            if (wiped) committed = { value };
            return value;
          },
          { shouldCommit: () => wiped },
        );
      } catch (error) {
        if (!committed) throw error;
        logMainProcessWarn(
          'Ending the service fence after Work Entry removal failed',
          error,
        );
        return committed.value;
      }
    },
    // The daemon opens the storage fence only when publication is ready.
    runWithScopeDeletion: (run) => run(),
    async publish(run) {
      await route.archiveWorkEntry(scope, run);
      wiped = true;
      await revokeScopeChatSecrets(scope);
    },
    get wiped(): boolean {
      return wiped;
    },
  };
}
