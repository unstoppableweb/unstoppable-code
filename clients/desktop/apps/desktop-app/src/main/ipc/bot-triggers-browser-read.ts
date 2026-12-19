/**
 * A custom Bot's triggers for web Remote Control's read-only Bot settings
 * (CAN-10466): `bots:triggers:read`, a thin projection over
 * `core.bots.settings.get` on its daemon route.
 *
 * - Only a browser controller's bridge is served, as the host admits only
 *   browsers to the channel (`controller-profile.ts`). This computer's own
 *   windows read triggers through Bot settings.
 * - The reply names each source's stored events and Linear label, only
 *   whether the webhook has a URL (its URL, token and id stay here), and the
 *   Bot's Answer Telegram messages switch (CAN-10499).
 * - CAN-10506: Gmail's events and filter (never `since`), and the Gmail
 *   poller's status while the Bot listens for new mail. Read only: the
 *   browser has no route to check now.
 * - It never throws, so no error text leaves: `off` while Bots or Bot
 *   triggers are off, `unreadable` for anything else.
 */
import type { BotTriggerSettings } from '@canopy/protocol/bots/bot-triggers';
import type { GmailTriggerStatus } from '@canopy/protocol/bots/gmail-trigger-status';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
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

/** What the read looks at in an IPC event: its sender. */
interface ReadEvent {
  readonly sender: { readonly id: number };
}

export interface BotTriggersBrowserReadDependencies {
  /** Whether the call comes from a browser controller's bridge. */
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isBotsEnabled: () => boolean;
  readonly isTriggersEnabled: () => boolean;
  readonly readSettings: (botId: BotId) => Promise<BotTriggersBrowserSettings>;
  /** CAN-10506: the Gmail poller's status (G5's main read). */
  readonly readGmailStatus: () => Promise<GmailTriggerStatus>;
}

/** The stored settings the read projects. */
export interface BotTriggersBrowserSettings {
  readonly triggers: BotTriggerSettings;
  readonly answersTelegram: boolean;
}

const UNREADABLE: RemoteBotTriggersReadReply = { status: 'unreadable' };

/** This computer's person, reading only. */
const READ_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-triggers-browser-read',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read],
};

/** The stored settings, through `core.bots.settings.get`'s daemon route. */
export function readBotTriggersThrough(
  runtime: () => DesktopCanopyDispatcher,
): (botId: BotId) => Promise<BotTriggersBrowserSettings> {
  return async (botId) => {
    const { triggers, answersTelegram } = await runtime().query(
      'core.bots.settings.get',
      { botId },
      { caller: READ_CALLER },
    );
    return { triggers, answersTelegram };
  };
}

export function createBotTriggersBrowserRead(
  dependencies: BotTriggersBrowserReadDependencies,
): (event: ReadEvent, request: unknown) => Promise<RemoteBotTriggersReadReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotTriggersReadRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.botId === APP_ADVISOR_BOT_ID)
      return UNREADABLE;
    if (!dependencies.isBotsEnabled() || !dependencies.isTriggersEnabled())
      return { status: 'off' };
    try {
      const { triggers, answersTelegram } = await dependencies.readSettings(
        parsed.data.botId,
      );
      // As the poller counts a listening Bot: New email on.
      const listens = triggers.gmail?.events.new_mail === true;
      return {
        status: 'ok',
        triggers: remoteBotTriggerSettings(triggers),
        answersTelegram,
        ...(listens
          ? { gmailStatus: await dependencies.readGmailStatus() }
          : {}),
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
