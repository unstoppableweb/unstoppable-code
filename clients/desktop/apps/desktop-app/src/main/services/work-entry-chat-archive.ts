import { logMainProcessWarn } from '../lib/main-process-logging';
import { revokeScopeChatSecrets } from '../agent-secrets/lifecycle';
import {
  createChatScopeRoute,
  type ArchiveChatCapture,
} from '../canopy-runtime/daemon-chat-scope-route';
import { withRemovalFence } from '../canopy-runtime/unattended-removal';
import type { ChatScopeKey } from './chat-state-contracts';

export interface WorkEntryChatArchive {
  runWithScopeDeletionLifecycle<T>(run: () => Promise<T>): Promise<T>;
  runWithScopeDeletion(run: () => Promise<void>): Promise<void>;
  publish(run: (capture?: ArchiveChatCapture) => Promise<void>): Promise<void>;
  readonly wiped: boolean;
}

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
    async runWithScopeDeletionLifecycle<T>(run: () => Promise<T>): Promise<T> {
      let committed: { value: T } | undefined;
      try {
        return await withRemovalFence(scope, run, (fenced, teardownLiveTurns) =>
          route.withFence(
            scope,
            'service',
            async () => {
              const value = await fenced();
              if (wiped) committed = { value };
              return value;
            },
            { teardownLiveTurns, shouldCommit: () => wiped },
          ),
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
    runWithScopeDeletion: (run) => run(),
    async publish(run) {
      await route.archiveWorkEntry(scope, run);
      wiped = true;
      const { forgetMainHostedChats } =
        await import('../canopy-runtime/daemon-chat-provider-event-route');
      forgetMainHostedChats(scope);
      await revokeScopeChatSecrets(scope);
    },
    get wiped(): boolean {
      return wiped;
    },
  };
}
