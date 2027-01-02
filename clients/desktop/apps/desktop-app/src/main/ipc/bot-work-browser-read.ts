import {
  botWorkDecisionWaits,
  type BotDecisionView,
  type BotWorkListResult,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  RemoteBotWorkReadRequestSchema,
  remoteBotWorkItem,
  type RemoteBotWorkReadReply,
} from '@canopy/protocol/remote-control/bot-work-read';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

interface ReadEvent {
  readonly sender: { readonly id: number };
}

export interface BotWorkBrowserReadDependencies {
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  readonly isEnabled: () => boolean;
  readonly list: (botId: BotId) => Promise<BotWorkListResult>;
  readonly listDecisions: (
    botId: BotId,
  ) => Promise<readonly BotDecisionView[] | null>;
}

const UNREADABLE: RemoteBotWorkReadReply = { status: 'unreadable' };

export function createBotWorkBrowserRead(
  dependencies: BotWorkBrowserReadDependencies,
): (event: ReadEvent, request: unknown) => Promise<RemoteBotWorkReadReply> {
  return async (event, request) => {
    if (!dependencies.isBrowserBridge(event)) return UNREADABLE;
    const parsed = RemoteBotWorkReadRequestSchema.safeParse(request);
    if (!parsed.success) return UNREADABLE;
    if (!dependencies.isEnabled()) return { status: 'off' };
    try {
      const [result, decisions] = await Promise.all([
        dependencies.list(parsed.data.botId),
        dependencies.listDecisions(parsed.data.botId),
      ]);
      if (!dependencies.isEnabled()) return { status: 'off' };
      return {
        status: 'ok',
        items: result.items.map(remoteBotWorkItem),
        checkIns: {
          enabled: result.checkIns.enabled,
          offerDismissed: result.checkIns.offerDismissed,
          activeHours: result.checkIns.activeHours,
        },
        ...(decisions === null
          ? {}
          : { decisionWaits: botWorkDecisionWaits(decisions, Date.now()) }),
      };
    } catch {
      return UNREADABLE;
    }
  };
}

export function registerBotWorkBrowserReadHandler(
  dependencies: BotWorkBrowserReadDependencies,
): void {
  const read = createBotWorkBrowserRead(dependencies);
  registerIpcHandler<[unknown], RemoteBotWorkReadReply>(
    IPC_CHANNELS.botWorkRead,
    (event, request) => read(event, request),
  );
}
