/**
 * Bot sharing's channels in Electron main (CAN-10047, CAN-9910).
 *
 * - Share, Publish update, Stop sharing (`bots:share:get-state`,
 *   `bots:share:publish`, `bots:share:stop`) and Add of a shared Bot
 *   (`bots:share:inspect-import`, `bots:share:import`) are core-daemon's
 *   (CAN-9910): the daemon is the share record's and pending-import store's
 *   one writer, on every OS, and main never makes share or import handlers of
 *   its own. A daemon that can't be reached, or an E2E build without its
 *   Cloud-account fixture (`CANOPY_E2E_DAEMON_CLOUD_ACCOUNT=1`), refuses the
 *   call; nothing runs in process.
 * - The sender is admitted here (only the live main frame of this computer's
 *   own app window); the daemon serves the rest. The route loads on the first
 *   call.
 * - Channel names, payloads and answers are the same as before.
 */
import type {
  BotShareImportResponse,
  BotShareInspectImportResponse,
  BotSharePublishResponse,
  BotShareRecordState,
  BotShareState,
  BotShareStopResponse,
} from '@canopy/protocol/bots/share-desktop';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { IpcMainInvokeEvent } from 'electron';
import { registerIpcHandler } from './register';
import type * as DaemonBotShareRoute from '../lib/daemon-bots-share-route';

export interface BotShareImportHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /**
   * Called once each Add has answered, whatever the outcome (CAN-9818): the
   * organization's suggested Bots are narrowed again by the copies now here.
   */
  readonly onImportAnswered?: () => void;
}

/**
 * CAN-9910: the Add-shared-Bot channels (`bots:share:inspect-import` and
 * `bots:share:import`), on core-daemon. Main admits only the live main frame
 * of this computer's own app window; the daemon runs the review and import.
 */
export function registerBotShareImportHandlers(
  dependencies: BotShareImportHandlerDependencies,
): void {
  const admitted = async (
    event: IpcMainInvokeEvent,
  ): Promise<typeof DaemonBotShareRoute> => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Shared Bots are added only in this computer’s app window.',
      );
    return import('../lib/daemon-bots-share-route');
  };
  registerIpcHandler<[unknown], BotShareInspectImportResponse>(
    IPC_CHANNELS.botsShareInspectImport,
    async (event, request) =>
      (await admitted(event)).inspectSharedBotImportInDaemon(request),
  );
  registerIpcHandler<[unknown], BotShareImportResponse>(
    IPC_CHANNELS.botsShareImport,
    async (event, request) => {
      try {
        return await (await admitted(event)).importSharedBotInDaemon(request);
      } finally {
        dependencies.onImportAnswered?.();
      }
    },
  );
}

/**
 * CAN-9910: the share channels, on core-daemon. The sender is admitted here
 * (only the live main frame of this computer's own app window); the daemon
 * serves the rest. The route loads on the first call.
 */
export function registerBotShareHandlers(dependencies: {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
}): void {
  registerDaemonBotShareHandlers(dependencies.isTrustedSender);
}

function registerDaemonBotShareHandlers(
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
): void {
  const admitted = async (
    event: IpcMainInvokeEvent,
  ): Promise<typeof DaemonBotShareRoute> => {
    if (!isTrustedSender(event))
      throw new Error('Bots are shared only in this computer’s app window.');
    return import('../lib/daemon-bots-share-route');
  };
  registerIpcHandler<[unknown], BotShareState | BotShareRecordState>(
    IPC_CHANNELS.botsShareGetState,
    async (event, request) =>
      (await admitted(event)).getBotShareStateInDaemon(request),
  );
  registerIpcHandler<[unknown], BotSharePublishResponse>(
    IPC_CHANNELS.botsSharePublish,
    async (event, request) =>
      (await admitted(event)).publishBotShareInDaemon(request),
  );
  registerIpcHandler<[unknown], BotShareStopResponse>(
    IPC_CHANNELS.botsShareStop,
    async (event, request) =>
      (await admitted(event)).stopBotShareInDaemon(request),
  );
}
