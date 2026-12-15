import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { definedBotChangeKeys } from '@canopy/protocol/canopy-core';
import type { AutomationAction, ScheduledActivity } from '../types';

/**
 * What a Bot routine may hold and still count as a plain prompt run as its
 * own Bot (CAN-9953). No agent schedule change asks the person any more
 * (headless, 2026-12-11); these facts still decide what a routine's Undo
 * may restore and whether a Bot runs an elevated routine.
 */

/**
 * A routine's settings: the action its workflow stands for now, and the
 * settings an update without an action saves back. The two differ once an
 * agent has edited the workflow: its saved grant no longer counts (CAN-9959),
 * whatever the workflow asks for.
 */
export interface BotRoutineSettings {
  action: AutomationAction;
  /** The keys of the settings it keeps: approval mode, plugins, model. */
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

/** The one saved setting any agent may choose, so keeping it never asks. */
const BOT_KEPT_KEYS: ReadonlySet<string> = new Set(['model']);

/**
 * The record's markers that make a routine installed, shared or remote.
 * Not `executionContext`: the host sets it from the saving chat on every
 * agent create, and no agent can choose it.
 */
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

/** The keys of `value` that hold a value; `undefined` is no field. */
export function definedKeys(value: object): string[] {
  return definedBotChangeKeys(value);
}

function onlyKeys(
  keys: readonly string[],
  allowed: ReadonlySet<string>,
): boolean {
  return keys.every((key) => allowed.has(key));
}

/**
 * A plain prompt run as the caller's own Bot: no approval mode, plugins,
 * connector writes, Work Entry or other Bot.
 */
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

/** Whether the settings a routine keeps are more than any agent may choose. */
function restoresElevatedSettings(keptKeys: readonly string[]): boolean {
  return !onlyKeys(keptKeys, BOT_KEPT_KEYS);
}

/**
 * A routine that is a plain prompt as its own Bot both as its workflow reads
 * now and with the settings it keeps.
 */
export function plainBotRoutine(
  settings: BotRoutineSettings,
  callerBotId: string,
): boolean {
  return (
    allowedBotRoutineAction(settings.action, callerBotId) &&
    !restoresElevatedSettings(settings.keptKeys)
  );
}
