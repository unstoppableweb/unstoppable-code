'use client';

/**
 * The task picker for a workflow input whose `hint-picker` is `task`: the
 * tasks of the project or Bot the input's steps post to. The host lists
 * them, since only it knows a place's tasks; the value stays the task's id,
 * the id a workflow's `task_id` takes.
 */
import type { JSX } from 'react';
import {
  PipelineIdSelect,
  pipelineIdEntries,
  type PipelineIdChoice,
  type PipelineIdEntry,
  type PipelineIdSelectProps,
} from './PipelineIdSelect';

/** The label a task input gets when its author wrote no description. */
export const PIPELINE_TASK_INPUT_LABEL = 'Task';
const TASK_PLACEHOLDER = 'Choose a task';
const LOADING_PLACEHOLDER = 'Loading tasks…';
// Shown for a saved value the list doesn't hold (an archived task, say), in
// place of the raw id, which can carry a branch name.
const UNLISTED_TASK_LABEL = 'Unlisted task';

/** A task the input can name: its id and the title its row shows. */
export type PipelineTaskChoice = PipelineIdChoice;

/** One row of the picker. */
export type PipelineTaskEntry = PipelineIdEntry;

/**
 * The picker's rows, or `null` when the place has no tasks, so the field
 * stays a text box. See {@link pipelineIdEntries}: tasks that share a title
 * are numbered, and a value that isn't listed stays selected as "Unlisted
 * task".
 */
export function pipelineTaskEntries(
  choices: readonly PipelineTaskChoice[],
  { value, required }: { readonly value: string; readonly required: boolean },
): PipelineTaskEntry[] | null {
  return pipelineIdEntries(choices, {
    value,
    required,
    unlistedLabel: UNLISTED_TASK_LABEL,
  });
}

export type PipelineTaskSelectProps = PipelineIdSelectProps;

/** The task dropdown. */
export function PipelineTaskSelect(
  props: PipelineTaskSelectProps,
): JSX.Element {
  return (
    <PipelineIdSelect
      {...props}
      keyPrefix="task"
      placeholder={TASK_PLACEHOLDER}
      loadingPlaceholder={LOADING_PLACEHOLDER}
    />
  );
}
