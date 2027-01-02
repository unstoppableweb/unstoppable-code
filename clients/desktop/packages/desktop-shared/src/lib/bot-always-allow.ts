import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { definedBotChangeKeys } from '@canopy/protocol/canopy-core';
import type { AutomationAction, ScheduledActivity } from '../types';

export interface BotRoutineSettings {
  action: AutomationAction;
  keptKeys: readonly string[];
}

const BOT_ACTION_KEYS: ReadonlySet<string> = new Set([
  'type',
  'botId',
  'sidebarGroupName',
  'prompt',
  'promptReferences',
  'planMode',
  'model',
  'modelConfig',
  'thinking',
]);

const BOT_KEPT_KEYS: ReadonlySet<string> = new Set(['model']);

export const BOT_ROUTINE_EXTRA_KEYS = [
  'dependencies',
  'artifactRepublish',
  'targetRequirement',
  'installedFrom',
  'sharedBotImport',
  'reviewHold',
  'publicInstallContext',
  'remote',
  'cloudSchedule',
  'cloudRecord',
  'agentScheduledSend',
] as const satisfies readonly (keyof ScheduledActivity)[];

export function definedKeys(value: object): string[] {
  return definedBotChangeKeys(value);
}

function onlyKeys(
  keys: readonly string[],
  allowed: ReadonlySet<string>,
): boolean {
  return keys.every((key) => allowed.has(key));
}

export function allowedBotRoutineAction(
  action: AutomationAction,
  callerBotId: string,
): boolean {
  if (action.type !== 'app_advisor_prompt') return false;
  if ((action.botId ?? APP_ADVISOR_BOT_ID) !== callerBotId) return false;
  if (!onlyKeys(definedKeys(action), BOT_ACTION_KEYS)) return false;
  return !(action.promptReferences ?? []).some(
    (reference) => reference.kind === 'plugin',
  );
}

function restoresElevatedSettings(keptKeys: readonly string[]): boolean {
  return !onlyKeys(keptKeys, BOT_KEPT_KEYS);
}

export function plainBotRoutine(
  settings: BotRoutineSettings,
  callerBotId: string,
): boolean {
  return (
    allowedBotRoutineAction(settings.action, callerBotId) &&
    !restoresElevatedSettings(settings.keptKeys)
  );
}
