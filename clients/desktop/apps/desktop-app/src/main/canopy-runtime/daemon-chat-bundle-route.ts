import { randomUUID } from 'node:crypto';
import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  CoreChatBundleDiscardParams,
  CoreChatBundleDiscardResult,
  CoreChatBundleExportParams,
  CoreChatBundleExportResult,
  CoreChatBundleInstallParams,
  CoreChatBundleInstallResult,
  CoreChatBundlePrepareParams,
  CoreChatBundlePrepareResult,
} from '@canopy/protocol/canopy-core';
import { openDaemonChatSession } from './daemon-chat-session';

/*
 * CAN-6995 (boss rulings 2a-1, 2a-2, 2a-3): a project bundle's chats are
 * copied by core-daemon (`core.chat.bundle.*`). Under the daemon agent host
 * route Electron main writes no chat storage for an export or an import: it
 * sends these, and a daemon it can't reach fails the export or import, typed,
 * with no fallback to its own writer.
 */

/** Where `core.chat.bundle.*` goes: every platform (win32 included). */
export const DAEMON_CHAT_BUNDLE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Whether a project bundle's chats are copied by core-daemon on this host. */
export function routesChatBundleToDaemon(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_CHAT_BUNDLE_PLATFORMS[platform] === true &&
    selectAgentHostRoute() === 'daemon'
  );
}

type BundleClient = Awaited<ReturnType<typeof openDaemonChatSession>>;

/** One bundle instruction on Electron main's chat write session. */
async function sendBundleInstruction<Result>(
  operation: string,
  send: (client: BundleClient, idempotencyKey: string) => Promise<Result>,
): Promise<Result> {
  try {
    return await runAgentHostWrite({
      operation,
      daemon: async (attempt) => {
        const client = await openDaemonChatSession(
          'electron-main:chat-lifecycle',
          ['core.chat.write'],
        );
        attempt.markReached();
        attempt.markDispatched();
        return send(client, randomUUID());
      },
    });
  } catch (error) {
    // A dispatched write with no answer stays an unknown outcome: the
    // import keeps its staging rather than discard it under the daemon.
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export function exportChatBundleOnDaemon(
  params: CoreChatBundleExportParams,
): Promise<CoreChatBundleExportResult> {
  return sendBundleInstruction('core.chat.bundle.export', (client, key) =>
    client.instruction('core.chat.bundle.export', params, {
      metadata: { idempotencyKey: key },
    }),
  );
}

export function prepareChatBundleOnDaemon(
  params: CoreChatBundlePrepareParams,
): Promise<CoreChatBundlePrepareResult> {
  return sendBundleInstruction('core.chat.bundle.prepare', (client, key) =>
    client.instruction('core.chat.bundle.prepare', params, {
      metadata: { idempotencyKey: key },
    }),
  );
}

export function installChatBundleOnDaemon(
  params: CoreChatBundleInstallParams,
): Promise<CoreChatBundleInstallResult> {
  return sendBundleInstruction('core.chat.bundle.install', (client, key) =>
    client.instruction('core.chat.bundle.install', params, {
      metadata: { idempotencyKey: key },
    }),
  );
}

export function discardChatBundleOnDaemon(
  params: CoreChatBundleDiscardParams,
): Promise<CoreChatBundleDiscardResult> {
  return sendBundleInstruction('core.chat.bundle.discard', (client, key) =>
    client.instruction('core.chat.bundle.discard', params, {
      metadata: { idempotencyKey: key },
    }),
  );
}
