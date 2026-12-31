/**
 * The Gmail poller's status for this computer's own windows (CAN-10506,
 * Gmail Bots G5): `bots:gmail-status:read` reads the last poll's outcome and
 * `bots:gmail-status:check` runs check now (one poll at most, joined with
 * any poll under way), then reads it. Both calls reach the daemon's
 * core.bots.gmail module through the desktop adapter.
 *
 * - Only the live main frame of one of this computer's app windows, with
 *   Bots on, and an empty request (none, or `{}`). Anything else answers
 *   `unavailable` and reads or polls nothing. Both channels are `blocked`
 *   for Remote Control; the web Portal reads the status through
 *   `bots:triggers:read`, never check now.
 * - It never throws, so no error text leaves main: a failed read answers
 *   `unavailable` too. The status itself is closed (kinds and booleans).
 */
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  GmailTriggerStatus,
  GmailTriggerStatusReply,
} from '@canopy/protocol/bots/gmail-trigger-status';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';

export interface BotGmailStatusHandlerDependencies<Event = IpcMainInvokeEvent> {
  /** True only for the live main frame of this computer's own app window. */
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
        // Bots turned off during check now's poll: answer as if off before.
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
