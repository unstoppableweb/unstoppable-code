import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  RemoteBotModeReadRequestSchema,
  type RemoteBotMode,
  type RemoteBotModeReadReply,
} from '@canopy/protocol/remote-control/bot-mode-read';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { registerIpcHandler } from './register';

interface ReadEvent {
  readonly sender: { readonly id: number };
}

export interface BotModeBrowserReadDependencies {
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isEnabled: () => boolean;
  readonly read: (botId: BotId) => Promise<RemoteBotMode>;
}

const UNREADABLE: RemoteBotModeReadReply = { status: 'unreadable' };

export function createBotModeBrowserRead(
  dependencies: BotModeBrowserReadDependencies,
): (event: ReadEvent, request: unknown) => Promise<RemoteBotModeReadReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotModeReadRequestSchema.safeParse(request);
    if (!parsed.success) return UNREADABLE;
    if (!dependencies.isEnabled()) return { status: 'off' };
    try {
      const botMode = await dependencies.read(parsed.data.botId);
      if (!dependencies.isEnabled()) return { status: 'off' };
      return { status: 'ok', botMode };
    } catch (error) {
      logMainProcessWarn(
        '[bots] mode not read for Remote Control',
        error instanceof CanopyOperationError
          ? { kind: error.payload.kind, code: error.payload.code }
          : undefined,
      );
      return UNREADABLE;
    }
  };
}

export function registerBotModeBrowserReadHandler(
  dependencies: BotModeBrowserReadDependencies,
): void {
  const read = createBotModeBrowserRead(dependencies);
  registerIpcHandler<[unknown], RemoteBotModeReadReply>(
    IPC_CHANNELS.botModeRead,
    (event, request) => read(event, request),
  );
}
