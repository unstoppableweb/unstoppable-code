import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  BotSignInsListResponse,
  BotSignInsResolveResponse,
} from '@canopy/desktop-shared/lib/bot-sign-ins';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  BOT_SIGN_IN_RESOLUTIONS,
  BotIdSchema,
  BotSignInItemIdSchema,
  type BotSignInListParams,
  type BotSignInListResult,
  type BotSignInResolveParams,
  type BotSignInResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  RemoteBotSignInsAnswerRequestSchema,
  RemoteBotSignInsReadRequestSchema,
  type RemoteBotSignInsAnswerReply,
  type RemoteBotSignInsReadReply,
} from '@canopy/protocol/remote-control/bot-sign-ins';
import { registerIpcHandler } from './register';

interface SenderEvent {
  readonly sender: { readonly id: number };
}

export interface BotSignInsHandlerDependencies {
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  readonly isBrowserBridge: (event: SenderEvent) => boolean;
  readonly isEnabled: () => boolean;
  readonly list: (params: BotSignInListParams) => Promise<BotSignInListResult>;
  readonly resolve: (
    params: BotSignInResolveParams,
  ) => Promise<BotSignInResolveResult>;
}

const ListSchema = z.strictObject({ botId: BotIdSchema.optional() });

const ResolveSchema = z.strictObject({
  botId: BotIdSchema,
  itemId: BotSignInItemIdSchema,
  resolution: z.enum(BOT_SIGN_IN_RESOLUTIONS),
});

function admit(
  dependencies: BotSignInsHandlerDependencies,
  event: IpcMainInvokeEvent,
): void {
  if (!dependencies.isTrustedSender(event))
    throw new Error(
      'Bot login items answer only in this computer’s app window.',
    );
}

export function createBotSignInsHandlers(
  dependencies: BotSignInsHandlerDependencies,
): {
  list(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotSignInsListResponse>;
  resolve(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotSignInsResolveResponse>;
  read(
    event: SenderEvent,
    request: unknown,
  ): Promise<RemoteBotSignInsReadReply>;
  answer(
    event: SenderEvent,
    request: unknown,
  ): Promise<RemoteBotSignInsAnswerReply>;
} {
  return {
    async list(event, request) {
      admit(dependencies, event);
      const parsed = ListSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot login items request.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const result = await dependencies.list(parsed.data);
        return { kind: 'ok', items: result.items };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async resolve(event, request) {
      admit(dependencies, event);
      const parsed = ResolveSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot login item change.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const result = await dependencies.resolve(parsed.data);
        return { kind: 'ok', result: result.kind };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async read(event, request) {
      if (!dependencies.isBrowserBridge(event)) return { status: 'unreadable' };
      const parsed = RemoteBotSignInsReadRequestSchema.safeParse(request);
      if (!parsed.success) return { status: 'unreadable' };
      if (!dependencies.isEnabled()) return { status: 'off' };
      try {
        const result = await dependencies.list({ botId: parsed.data.botId });
        return {
          status: 'ok',
          items: result.items.map((item) => ({
            itemId: item.itemId,
            botId: item.botId,
            origin: item.origin,
            lastAt: item.lastAt,
            runTitle: item.runTitle,
          })),
        };
      } catch {
        return { status: 'unreadable' };
      }
    },
    async answer(event, request) {
      if (!dependencies.isBrowserBridge(event)) return { status: 'refused' };
      const parsed = RemoteBotSignInsAnswerRequestSchema.safeParse(request);
      if (!parsed.success) return { status: 'refused' };
      if (!dependencies.isEnabled()) return { status: 'off' };
      try {
        const result = await dependencies.resolve(parsed.data);
        return { status: result.kind };
      } catch {
        return { status: 'refused' };
      }
    },
  };
}

export function registerBotSignInsHandlers(
  dependencies: BotSignInsHandlerDependencies,
): void {
  const handlers = createBotSignInsHandlers(dependencies);
  registerIpcHandler<[unknown], BotSignInsListResponse>(
    IPC_CHANNELS.botSignInsList,
    (event, request) => handlers.list(event, request),
  );
  registerIpcHandler<[unknown], BotSignInsResolveResponse>(
    IPC_CHANNELS.botSignInsResolve,
    (event, request) => handlers.resolve(event, request),
  );
  registerIpcHandler<[unknown], RemoteBotSignInsReadReply>(
    IPC_CHANNELS.botSignInsRead,
    (event, request) => handlers.read(event, request),
  );
  registerIpcHandler<[unknown], RemoteBotSignInsAnswerReply>(
    IPC_CHANNELS.botSignInsAnswer,
    (event, request) => handlers.answer(event, request),
  );
}
