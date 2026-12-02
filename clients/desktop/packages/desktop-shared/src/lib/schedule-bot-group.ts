/**
 * CAN-7401: a workflow step that starts a Bot task in a sidebar group
 * (`builtin/create-bot-entry` with `group`) runs only in the default Bot,
 * since a custom Bot's workspace has no sidebar groups. The run refuses a
 * custom Bot there, so every save that could pair the two checks this one
 * rule first: the workflow page's Save, the pipeline save in main and each
 * schedule write in main.
 */
import { APP_ADVISOR_BOT_ID } from '@canopy/agent-actions/families/bots/actions';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { scheduleRunEvent } from './schedule-run-event';
import { workflowBotInputs } from './shared-workflow-inputs';

/** Why a schedule that runs a grouped step in a custom Bot can't save. */
export const SCHEDULE_BOT_GROUP_MESSAGE = `This schedule adds its tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join. Pick ${ORCHESTRATOR_LABEL} as its Bot.`;

/** A declared input default as the text a schedule stores. */
function defaultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return '';
}

/**
 * The first Bot input that would run a grouped `builtin/create-bot-entry`
 * step of `pipeline` in a custom Bot, given a schedule's inputs, or
 * undefined. An empty value runs with the input's default, as the run
 * resolves it.
 */
export function scheduleBotGroupConflict(
  pipeline: Pipeline | null | undefined,
  inputs: ReadonlyMap<string, string>,
): string | undefined {
  if (!pipeline) return undefined;
  const bots = workflowBotInputs(pipeline);
  if (![...bots.values()].some((input) => input.grouped)) return undefined;
  const event =
    scheduleRunEvent(getTriggerTypes(pipeline.on)) === 'workflow'
      ? 'workflow'
      : 'dispatch';
  const definitions = getTriggerInputDefs(pipeline.on, event) ?? {};
  for (const [key, input] of bots) {
    if (!input.grouped) continue;
    const value =
      inputs.get(key)?.trim() || defaultText(definitions[key]?.default).trim();
    if (value !== '' && value !== APP_ADVISOR_BOT_ID) return key;
  }
  return undefined;
}

/** Whether any step of `pipeline` starts a Bot task in a sidebar group. */
export function pipelineGroupsBotEntries(
  pipeline: Pipeline | null | undefined,
): boolean {
  return [...workflowBotInputs(pipeline ?? null).values()].some(
    (input) => input.grouped,
  );
}
