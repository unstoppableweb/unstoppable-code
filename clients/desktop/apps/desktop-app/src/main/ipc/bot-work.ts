import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  BotWorkApplyResponse,
  BotWorkListResponse,
  BotWorkPanelOpenRequest,
} from '@canopy/desktop-shared/lib/bot-work';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  BOT_WORK_PERSON_STATUSES,
  BotIdSchema,
  BotWorkItemIdSchema,
} from '@canopy/protocol/canopy-core';
import {
  applyBotWorkInDaemon,
  listBotWorkInDaemon,
} from '../lib/daemon-bots-route';
import { registerIpcHandler } from './register';
import {
  recordBotWorkItemChange,
  recordBotWorkPanelView,
} from '../bots/work-telemetry';

/*
 * A Bot's Work panel on this computer: `bots:work:list` reads the Bot's work
 * record and `bots:work:apply` sends the person's Pause, Resume, Mark as
 * done, Stop or Delete. Both are thin projections over `core.bots.work.*`
 * on core-daemon, the record's only writer. Main sets who made the change
 * (the person); nothing here reads or writes the file. `bots:work:open-panel`
 * is window navigation only: a Bot chat's Open shows the panel in the main
 * window, where it lives.
 */

export interface BotWorkHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  /** The Bots gate and the Bot work switch. */
  readonly isEnabled: () => boolean;
  /**
   * Shows the panel in the main window: Open on a chat's tracking line or
   * the check-in card, from the Bot page or the main window.
   */
  readonly showPanel: (request: BotWorkPanelOpenRequest) => void;
}

const ListSchema = z.strictObject({ botId: BotIdSchema });

const ApplySchema = z.strictObject({
  botId: BotIdSchema,
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('set_status'),
      itemId: BotWorkItemIdSchema,
      status: z.enum(BOT_WORK_PERSON_STATUSES),
      expectedRevision: z.int().min(1),
    }),
    z.strictObject({
      kind: z.literal('delete'),
      itemId: BotWorkItemIdSchema,
      expectedRevision: z.int().min(1),
    }),
  ]),
});

const OpenPanelSchema = z.strictObject({
  botId: BotIdSchema,
  itemId: BotWorkItemIdSchema.nullable(),
  entryPoint: z.enum(['header', 'chat_line', 'check_in_card']),
});

const REFUSALS = new Set([
  'revision_conflict',
  'item_not_found',
  'not_allowed',
  'invalid_change',
] as const);

function refusalOf(
  error: unknown,
): Extract<BotWorkApplyResponse, { kind: 'refused' }>['reason'] | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const details: unknown = error.payload.details;
  if (typeof details !== 'object' || details === null) return null;
  const reason: unknown = Reflect.get(details, 'reason');
  for (const known of REFUSALS) if (known === reason) return known;
  return null;
}

function admit(
  dependencies: BotWorkHandlerDependencies,
  event: IpcMainInvokeEvent,
): void {
  if (!dependencies.isTrustedSender(event))
    throw new Error('Bot work answers only in this computer’s app window.');
}

export function createBotWorkHandlers(
  dependencies: BotWorkHandlerDependencies,
): {
  list(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotWorkListResponse>;
  apply(
    event: IpcMainInvokeEvent,
    request: unknown,
  ): Promise<BotWorkApplyResponse>;
  openPanel(event: IpcMainInvokeEvent, request: unknown): void;
} {
  return {
    async list(event, request) {
      admit(dependencies, event);
      const parsed = ListSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot work request.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const result = await listBotWorkInDaemon({
          botId: parsed.data.botId,
          status: 'all',
        });
        return { kind: 'ok', items: result.items, checkIns: result.checkIns };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async apply(event, request) {
      admit(dependencies, event);
      const parsed = ApplySchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Bot work change.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const result = await applyBotWorkInDaemon({
          botId: parsed.data.botId,
          actor: 'person',
          requestKey: `bot-work:person:${randomUUID()}`,
          change: parsed.data.change,
        });
        recordBotWorkItemChange(parsed.data.botId, {
          created: false,
          status: result.item.status,
          statusChanged: parsed.data.change.kind === 'set_status',
        });
        return { kind: 'ok', item: result.item };
      } catch (error) {
        const reason = refusalOf(error);
        if (reason !== null) return { kind: 'refused', reason };
        if (
          error instanceof CanopyOperationError &&
          Reflect.get(Object(error.payload.details), 'outcomeUnknown') === true
        )
          return { kind: 'outcome_unknown' };
        return { kind: 'unavailable' };
      }
    },
    openPanel(event, request) {
      admit(dependencies, event);
      const parsed = OpenPanelSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid Work panel request.');
      if (!dependencies.isEnabled()) return;
      recordBotWorkPanelView(parsed.data.botId, parsed.data.entryPoint);
      // The header opens the panel beside itself.
      if (parsed.data.entryPoint !== 'header')
        dependencies.showPanel(parsed.data);
    },
  };
}

export function registerBotWorkHandlers(
  dependencies: BotWorkHandlerDependencies,
): void {
  const handlers = createBotWorkHandlers(dependencies);
  registerIpcHandler<[unknown], BotWorkListResponse>(
    IPC_CHANNELS.botWorkList,
    (event, request) => handlers.list(event, request),
  );
  registerIpcHandler<[unknown], BotWorkApplyResponse>(
    IPC_CHANNELS.botWorkApply,
    (event, request) => handlers.apply(event, request),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.botWorkOpenPanel,
    (event, request) => handlers.openPanel(event, request),
  );
}
