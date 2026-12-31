'use client';

import type { JSX } from 'react';
import {
  PipelineIdSelect,
  pipelineIdEntries,
  type PipelineIdChoice,
  type PipelineIdEntry,
  type PipelineIdSelectProps,
} from './PipelineIdSelect';

export const PIPELINE_TASK_INPUT_LABEL = 'Task';
const TASK_PLACEHOLDER = 'Choose a task';
const LOADING_PLACEHOLDER = 'Loading tasks…';
const UNLISTED_TASK_LABEL = 'Unlisted task';

export type PipelineTaskChoice = PipelineIdChoice;

export type PipelineTaskEntry = PipelineIdEntry;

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
