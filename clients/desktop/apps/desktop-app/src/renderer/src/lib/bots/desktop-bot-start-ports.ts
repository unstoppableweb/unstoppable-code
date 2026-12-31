/**
 * The desktop authorities Turn on writes through (CAN-10619): the Schedules
 * tab's automation reads and writes, and the Triggers tab's save routes
 * (its triggers, and Answer Telegram messages for CAN-10623).
 */
import {
  botScheduleRows,
  type BotScheduleRow,
} from '@canopy/protocol/bots/bot-schedules';
import type { BotId } from '@canopy/protocol/chat-targets';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { workflowTargetsBot } from '@canopy/pipeline-interop/workflow-target';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import type { BotStartPorts } from './applyBotStart';
import {
  saveDesktopBotAnswersTelegram,
  saveDesktopBotTriggerChange,
} from './desktop-bots-client';

/** A Bot's routines as main lists them, with what each chat routine sends. */
export interface DesktopBotRoutines {
  readonly rows: readonly BotScheduleRow[];
  /** The prompt each chat routine sends, by id. */
  readonly prompts: ReadonlyMap<string, string>;
  /** CAN-10514: each routine's stored revision as read with its prompt. */
  readonly revisions: ReadonlyMap<string, string>;
}

/** The Bot's schedules are the Schedules tab's: main's target read. */
export async function readDesktopBotRoutines(
  botId: BotId,
): Promise<DesktopBotRoutines> {
  const response = await window.api.automations.list({
    includeWorkflowTargets: true,
  });
  const activities = response.activities.filter((activity) =>
    workflowTargetsBot(activity.target, botId),
  );
  const prompts = new Map<string, string>();
  const revisions = new Map<string, string>();
  for (const { id, action, updatedAt } of activities) {
    revisions.set(id, updatedAt);
    if ('prompt' in action && typeof action.prompt === 'string')
      prompts.set(id, action.prompt);
  }
  return {
    rows: botScheduleRows(activities, new Date()),
    prompts,
    revisions,
  };
}

export const DESKTOP_BOT_START_PORTS: BotStartPorts = {
  readSchedules: async (botId) => (await readDesktopBotRoutines(botId)).rows,
  updateSchedule: ({ id, enabled, expression, reviewedRevision }) =>
    useAutomationsStore.getState().updateActivity({
      id,
      enabled,
      ...(reviewedRevision === undefined ? {} : { reviewedRevision }),
      ...(expression === null
        ? {}
        : { schedule: { kind: 'cron', expression, timezone: 'local' } }),
    }),
  createSchedule: (request) =>
    useAutomationsStore.getState().createActivity(request),
  readTriggers: async (botId) => {
    const { triggers, createdFromTemplate } =
      await window.api.bots.loadTriggers({ botId });
    return { triggers, createdFromTemplate };
  },
  saveTriggerChange: saveDesktopBotTriggerChange,
  triggersEnabled: () =>
    useFeatureFlagsStore
      .getState()
      .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key),
  // CAN-10646: the one read of a Bot's triggers (core.bots.triggers.get);
  // a new Bot is a custom Bot, whose read always carries the switch.
  readAnswersTelegram: async (botId) =>
    (await window.api.bots.loadTriggers({ botId })).answersTelegram ?? false,
  saveAnswersTelegram: saveDesktopBotAnswersTelegram,
};
