/**
 * A Bot's work record for web Remote Control's read-only Work panel:
 * `bots:work:read`, a thin projection over `core.bots.work.list` on the
 * daemon route, the record's only reader and writer.
 *
 * - Only a browser controller's bridge is served, as the host admits only
 *   browsers to the channel (`controller-profile.ts`). This computer's own
 *   windows read the record over `bots:work:list`.
 * - Items are copied key by key (`remoteBotWorkItem`); the browser changes
 *   nothing.
 * - It never throws, so no error text leaves: `off` while Bots or Bot work
 *   are off (checked again after the read), `unreadable` for anything else.
 */
import type { BotWorkListResult } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  RemoteBotWorkReadRequestSchema,
  remoteBotWorkItem,
  type RemoteBotWorkReadReply,
} from '@canopy/protocol/remote-control/bot-work-read';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

/** What the read looks at in an IPC event: its sender. */
interface ReadEvent {
  readonly sender: { readonly id: number };
}

export interface BotWorkBrowserReadDependencies {
  /** Whether the call comes from a browser controller's bridge. */
  readonly isBrowserBridge: (event: ReadEvent) => boolean;
  /** The Bots gate and the Bot work switch. */
  readonly isEnabled: () => boolean;
  /** `core.bots.work.list` on the daemon route. */
  readonly list: (botId: BotId) => Promise<BotWorkListResult>;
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
      const result = await dependencies.list(parsed.data.botId);
      // Bots or Bot work may have turned off while the read ran.
      if (!dependencies.isEnabled()) return { status: 'off' };
      return {
        status: 'ok',
        items: result.items.map(remoteBotWorkItem),
        checkIns: {
          enabled: result.checkIns.enabled,
          offerDismissed: result.checkIns.offerDismissed,
          activeHours: result.checkIns.activeHours,
        },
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
