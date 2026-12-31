import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  GmailTriggerStatus,
  GmailTriggerStatusReply,
} from '@canopy/protocol/bots/gmail-trigger-status';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

export interface BotGmailStatusHandlerDependencies<Event = IpcMainInvokeEvent> {
  readonly isTrustedSender: (event: Event) => boolean;
  readonly isBotsEnabled: () => boolean;
  readonly read: () => Promise<GmailTriggerStatus>;
  readonly check: () => Promise<GmailTriggerStatus>;
}

const EmptyRequestSchema = z.strictObject({}).optional();
const UNAVAILABLE: GmailTriggerStatusReply = { state: 'unavailable' };

export function createBotGmailStatusHandlers<Event>(
  dependencies: BotGmailStatusHandlerDependencies<Event>,
): Record<
  'read' | 'check',
  (event: Event, request: unknown) => Promise<GmailTriggerStatusReply>
> {
  const serve =
    (run: () => Promise<GmailTriggerStatus>) =>
    async (
      event: Event,
      request: unknown,
    ): Promise<GmailTriggerStatusReply> => {
      if (
        !dependencies.isTrustedSender(event) ||
        !EmptyRequestSchema.safeParse(request).success ||
        !dependencies.isBotsEnabled()
      )
        return UNAVAILABLE;
      try {
        const status = await run();
        return dependencies.isBotsEnabled() ? status : UNAVAILABLE;
      } catch {
        return UNAVAILABLE;
      }
    };
  return { read: serve(dependencies.read), check: serve(dependencies.check) };
}

export function registerBotGmailStatusHandlers(
  dependencies: BotGmailStatusHandlerDependencies,
): void {
  const handlers = createBotGmailStatusHandlers(dependencies);
  registerIpcHandler<[unknown], GmailTriggerStatusReply>(
    IPC_CHANNELS.botsGmailStatusRead,
    (event, request) => handlers.read(event, request),
  );
  registerIpcHandler<[unknown], GmailTriggerStatusReply>(
    IPC_CHANNELS.botsGmailStatusCheck,
    (event, request) => handlers.check(event, request),
  );
}
