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
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly onImportAnswered?: () => void;
}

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

export function registerBotShareHandlers(dependencies: {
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
