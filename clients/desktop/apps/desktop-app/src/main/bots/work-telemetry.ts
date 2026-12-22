import { createDesktopInstrumentationOperationKey } from '@canopy/desktop-instrumentation';
import {
  startDesktopOperation,
  succeedDesktopOperation,
} from '@canopy/desktop-instrumentation/node';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotWorkStatus } from '@canopy/protocol/canopy-core';

/*
 * Bot work product events (CAN-10696). Each carries the Bot's kind
 * (`default` for the Orchestrator, `custom` otherwise) and fixed values only:
 * never a Bot's name, an item's text or a suggestion. Capture follows the
 * desktop's product-event consent; telemetry never affects the work.
 */

type BotKind = 'default' | 'custom';

function botKind(botId: string): BotKind {
  return botId === APP_ADVISOR_BOT_ID ? 'default' : 'custom';
}

type BotWorkOperation =
  | 'canopy.bot_work_panel_view'
  | 'canopy.bot_work_check_ins_update'
  | 'canopy.bot_work_item_create'
  | 'canopy.bot_work_item_end'
  | 'canopy.bot_work_check_in_send'
  | 'canopy.bot_work_check_in_turn_end'
  | 'canopy.bot_work_suggestion_create'
  | 'canopy.bot_work_suggestion_fail';

function send(
  operation: BotWorkOperation,
  botId: string,
  context: Readonly<Record<string, string | number | boolean>> = {},
): void {
  try {
    const operationKey = createDesktopInstrumentationOperationKey(
      `${operation}:${String(Date.now())}`,
    );
    const full = { ...context, bot_kind: botKind(botId) };
    startDesktopOperation(operation, { operationKey, context: full });
    succeedDesktopOperation(operation, { operationKey, context: full });
  } catch {
    // Telemetry never affects the work.
  }
}

const CLOSED: ReadonlySet<BotWorkStatus> = new Set([
  'done',
  'failed',
  'stopped',
]);

export function recordBotWorkPanelView(
  botId: string,
  entryPoint: 'header' | 'chat_line' | 'check_in_card',
): void {
  send('canopy.bot_work_panel_view', botId, { entry_point: entryPoint });
}

export function recordBotCheckInsUpdate(
  botId: string,
  enabled: boolean,
  surface: 'chat_card' | 'item' | 'settings',
): void {
  send('canopy.bot_work_check_ins_update', botId, {
    is_enabled: enabled,
    change_surface: surface,
  });
}

/**
 * After a change to one item: created, and closed when this change moved it
 * to a closed status.
 */
export function recordBotWorkItemChange(
  botId: string,
  change: {
    readonly created: boolean;
    readonly status: BotWorkStatus;
    readonly statusChanged: boolean;
  },
): void {
  if (change.created) send('canopy.bot_work_item_create', botId);
  if (change.statusChanged && CLOSED.has(change.status))
    send('canopy.bot_work_item_end', botId, { item_status: change.status });
}

export function recordBotCheckInSend(botId: string, dueCount: number): void {
  send('canopy.bot_work_check_in_send', botId, { due_count: dueCount });
}

export function recordBotCheckInTurnEnd(botId: string, quiet: boolean): void {
  send('canopy.bot_work_check_in_turn_end', botId, { is_quiet: quiet });
}

export function recordBotSuggestion(
  botId: string,
  outcome:
    | { readonly granted: true }
    | { readonly granted: false; readonly reason: string },
): void {
  if (outcome.granted) send('canopy.bot_work_suggestion_create', botId);
  else
    send('canopy.bot_work_suggestion_fail', botId, {
      refusal_reason: outcome.reason,
    });
}
