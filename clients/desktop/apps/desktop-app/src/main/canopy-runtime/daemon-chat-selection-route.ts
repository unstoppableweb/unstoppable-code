import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type {
  CoreChatSelectionChange,
  CoreChatSelectionsRewriteResult,
} from '@canopy/protocol/canopy-core';
import { daemonSession } from './daemon-chat-scope-session';
import { resolveDaemonChatRoute } from './daemon-chat-session';

const OPERATION = 'core.chat.selections.rewrite';
const REWRITE_DEADLINE_MS = 10 * 60_000;

export const DAEMON_CHAT_SELECTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function routesSavedChatSelectionsToDaemon(): boolean {
  return resolveDaemonChatRoute(DAEMON_CHAT_SELECTION_PLATFORMS)() === 'daemon';
}

function unavailable(cause?: unknown): CanopyOperationError {
  return classifyError(
    new CanopyOperationError(
      {
        kind: 'unavailable',
        message:
          "Couldn't reach the app's background service, so nothing was changed. Try again.",
        retry: { kind: 'same_request' },
      },
      cause,
    ),
    'external.service_unavailable',
  );
}

export async function assertSavedChatSelectionsReachable(): Promise<void> {
  let served: boolean;
  try {
    served = (await daemonSession()).manifest.has('operations', OPERATION);
  } catch (error) {
    throw unavailable(error);
  }
  if (!served) throw unavailable();
}

export async function rewriteSavedChatSelectionsOnDaemon(
  workspaceId: string,
  change: CoreChatSelectionChange,
): Promise<CoreChatSelectionsRewriteResult> {
  try {
    return await runAgentHostWrite({
      operation: OPERATION,
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        attempt.markDispatched();
        return client.instruction(
          'core.chat.selections.rewrite',
          { workspaceId, change },
          {
            metadata: {
              deadlineAt: new Date(
                Date.now() + REWRITE_DEADLINE_MS,
              ).toISOString(),
            },
          },
        );
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
