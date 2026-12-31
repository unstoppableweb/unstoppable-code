import type { BotTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import type { GmailTriggerStatus } from '@canopy/protocol/bots/gmail-trigger-status';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  RemoteBotTriggersReadRequestSchema,
  remoteBotTriggerSettings,
  type RemoteBotTriggersReadReply,
} from '@canopy/protocol/remote-control/bot-triggers-read';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  BOT_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { registerIpcHandler } from './register';

interface ReadEvent {
  readonly sender: { readonly id: number };
}

export interface BotTriggersBrowserReadDependencies {
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isBotsEnabled: () => boolean;
  readonly isTriggersEnabled: () => boolean;
  readonly readSettings: (botId: BotId) => Promise<BotTriggersBrowserSettings>;
  readonly readGmailStatus: () => Promise<GmailTriggerStatus>;
}

export interface BotTriggersBrowserSettings {
  readonly triggers: BotTriggerSettings;
  readonly answersTelegram?: boolean;
}

const UNREADABLE: RemoteBotTriggersReadReply = { status: 'unreadable' };

const READ_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-triggers-browser-read',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read],
};

export function readBotTriggersThrough(
  runtime: () => DesktopCanopyDispatcher,
): (botId: BotId) => Promise<BotTriggersBrowserSettings> {
  return async (botId) => {
    const { triggers, answersTelegram } = await runtime().query(
      'core.bots.triggers.get',
      { botId },
      { caller: READ_CALLER },
    );
    return answersTelegram === undefined
      ? { triggers }
      : { triggers, answersTelegram };
  };
}

export function createBotTriggersBrowserRead(
  dependencies: BotTriggersBrowserReadDependencies,
): (event: ReadEvent, request: unknown) => Promise<RemoteBotTriggersReadReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotTriggersReadRequestSchema.safeParse(request);
    if (!parsed.success) return UNREADABLE;
    const off = (): boolean =>
      !dependencies.isBotsEnabled() || !dependencies.isTriggersEnabled();
    if (off()) return { status: 'off' };
    try {
      const { triggers, answersTelegram } = await dependencies.readSettings(
        parsed.data.botId,
      );
      const listens = triggers.gmail?.events.new_mail === true;
      const gmailStatus = listens
        ? await dependencies.readGmailStatus()
        : undefined;
      if (off()) return { status: 'off' };
      return {
        status: 'ok',
        triggers: remoteBotTriggerSettings(triggers),
        ...(answersTelegram === undefined ? {} : { answersTelegram }),
        ...(gmailStatus === undefined ? {} : { gmailStatus }),
      };
    } catch {
      return UNREADABLE;
    }
  };
}

export function registerBotTriggersBrowserReadHandler(
  dependencies: BotTriggersBrowserReadDependencies,
): void {
  const read = createBotTriggersBrowserRead(dependencies);
  registerIpcHandler<[unknown], RemoteBotTriggersReadReply>(
    IPC_CHANNELS.botsTriggersRead,
    (event, request) => read(event, request),
  );
}
