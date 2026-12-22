import type { JSX } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { WorkflowBotInput } from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { PipelineInputTaskPlace } from '@canopy/execution-engine/pipelines/input-pickers';
import {
  PIPELINE_PROJECT_INPUT_LABEL,
  PIPELINE_TASK_INPUT_LABEL,
  PipelineProjectSelect,
  PipelineTaskSelect,
  pipelineTaskEntries,
  usePipelineProjectEntries,
  type PipelineProjectKind,
} from '@canopy/ui-app/workflows';
import { FormField, TextInput } from '@canopy/ui-shared/components';
import { BOT_PRIMARY_SCOPE_ID } from '@canopy/protocol/chat-targets';
import {
  useWorkflowTaskChoices,
  withBotPrimaryTaskChoice,
  workflowTaskProjectId,
} from '@/lib/workflowTaskChoices';
import { BotPickerField } from '../../automations/form/AutomationFormBotField';
import {
  botPickerShown,
  customBotOfInput,
} from '../../automations/form/automationFormState';

/** A workflow input a step takes as its Bot, as `workflowBotInputs` reads it. */
export type ScheduleBotInput = WorkflowBotInput;

/**
 * An input that shows a picker in place of a text box: a project, or a task
 * of the place its steps post to (`placeDefault` is that place input's
 * declared default, which a run takes while the schedule leaves it blank).
 */
export type SchedulePickerInput =
  | {
      readonly picker: 'project';
      readonly projectKind: PipelineProjectKind | undefined;
    }
  | {
      readonly picker: 'task';
      readonly place: PipelineInputTaskPlace;
      readonly placeDefault: string;
    };

/** The plain name a picker's conventional input (`project_id`, `task_id`) shows. */
const PICKER_LABELS: Readonly<Record<string, string>> = {
  project_id: PIPELINE_PROJECT_INPUT_LABEL,
  task_id: PIPELINE_TASK_INPUT_LABEL,
};

function ScheduleValueField({
  name,
  value,
  values,
  required,
  disabled,
  picker,
  offersPrimaryChat,
  onChange,
}: {
  readonly name: string;
  readonly value: string;
  /** Every input's value, for the place a task input's tasks belong to. */
  readonly values: ReadonlyMap<string, string>;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly picker: SchedulePickerInput | undefined;
  /** Whether a task picker lists its Bot's Primary chat first (CAN-10659). */
  readonly offersPrimaryChat: boolean;
  readonly onChange: (value: string) => void;
}): JSX.Element {
  const projectEntries = usePipelineProjectEntries(
    picker?.picker === 'project',
    {
      value,
      required,
      projectKind:
        picker?.picker === 'project' ? picker.projectKind : undefined,
    },
  );
  const taskChoices = useWorkflowTaskChoices(
    picker?.picker === 'task'
      ? workflowTaskProjectId(
          picker.place,
          (input) => values.get(input) || picker.placeDefault,
        )
      : null,
  );
  const taskEntries =
    taskChoices === undefined || taskChoices === null
      ? taskChoices
      : pipelineTaskEntries(
          offersPrimaryChat
            ? withBotPrimaryTaskChoice(taskChoices)
            : taskChoices,
          { value, required },
        );
  const testId = `workflow-schedule-input-${name}`;
  const shown =
    picker?.picker === 'project' && projectEntries !== null
      ? { picker: 'project' as const, entries: projectEntries }
      : picker?.picker === 'task' && taskEntries !== null
        ? { picker: 'task' as const, entries: taskEntries }
        : null;
  const label =
    shown === null
      ? required
        ? `${name} (required)`
        : name
      : `${PICKER_LABELS[name] ?? name}${required ? '' : ' (optional)'}`;
  return (
    <FormField label={label}>
      {(control) =>
        shown?.picker === 'project' ? (
          <PipelineProjectSelect
            {...control}
            data-testid={testId}
            entries={shown.entries}
            value={value}
            onChange={onChange}
            disabled={disabled}
            required={required}
          />
        ) : shown?.picker === 'task' ? (
          <PipelineTaskSelect
            {...control}
            data-testid={testId}
            entries={shown.entries}
            value={value}
            onChange={onChange}
            disabled={disabled}
            required={required}
          />
        ) : (
          <TextInput
            {...control}
            data-testid={testId}
            value={value}
            disabled={disabled}
            onChange={(event): void => onChange(event.target.value)}
          />
        )
      }
    </FormField>
  );
}

/**
 * Why a schedule's Bot can't change here, or undefined when it can. A
 * schedule that posts to an existing work entry keeps it in that entry's Bot.
 * A grouped schedule stays on the default Bot, since a custom Bot's tasks
 * can't join a sidebar group; one already on a custom Bot (a Raw YAML edit)
 * stays pickable so the default Bot can be picked back, and Save refuses it.
 */
function botLock(
  bot: ScheduleBotInput,
  customBotId: string | undefined,
): { readonly description: string; readonly locked: boolean } | undefined {
  if (!bot.createsEntry)
    return {
      description:
        'This schedule posts to an existing work entry, so its Bot stays the same.',
      locked: true,
    };
  if (bot.grouped)
    return {
      description: `This schedule adds its tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join, so its Bot stays the same.`,
      locked: customBotId === undefined,
    };
  return undefined;
}

/**
 * The inputs a workflow schedule runs with (CAN-5782). A saved Bot schedule's
 * owned workflow takes its Bot as an input (CAN-7401): that input shows as
 * the Bot picker, or its notice, never as the raw id. A project or task input
 * shows its picker where the host can list the choices.
 */
export function ScheduleInputFields({
  keys,
  values,
  requiredInputs,
  botInputs,
  pickerInputs,
  disabled,
  ownerDocument,
  onChange,
}: {
  readonly keys: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly requiredInputs: ReadonlySet<string>;
  readonly botInputs: ReadonlyMap<string, ScheduleBotInput>;
  readonly pickerInputs: ReadonlyMap<string, SchedulePickerInput> | undefined;
  readonly disabled: boolean;
  readonly ownerDocument?: Document;
  readonly onChange: (key: string, value: string) => void;
}): JSX.Element | null {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  const shown = keys.filter(
    (key) =>
      !botInputs.has(key) ||
      botPickerShown(bots, customBotOfInput(values.get(key))),
  );
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="workflow-schedule-inputs">
      <p className="text-xs font-medium fg-secondary">Runs with</p>
      {shown.map((key) => {
        const bot = botInputs.get(key);
        if (bot !== undefined) {
          const customBotId = customBotOfInput(values.get(key));
          const lock = botLock(bot, customBotId);
          return (
            <BotPickerField
              key={key}
              bots={bots}
              customBotId={customBotId}
              disabled={disabled || lock?.locked === true}
              {...(lock !== undefined ? { description: lock.description } : {})}
              {...(ownerDocument !== undefined ? { ownerDocument } : {})}
              onPick={(botId): void => onChange(key, botId)}
              testId="workflow-schedule-bot"
            />
          );
        }
        const picker = pickerInputs?.get(key);
        const value = values.get(key) ?? '';
        return (
          <ScheduleValueField
            key={key}
            name={key}
            value={value}
            values={values}
            required={requiredInputs.has(key)}
            disabled={disabled}
            picker={picker}
            offersPrimaryChat={
              picker?.picker === 'task' &&
              picker.place.kind === 'bot' &&
              'input' in picker.place &&
              botInputs.has(picker.place.input) &&
              (bots !== null || value === BOT_PRIMARY_SCOPE_ID)
            }
            onChange={(next): void => onChange(key, next)}
          />
        );
      })}
    </div>
  );
}
