import { useId, type JSX } from 'react';
import { WORKTREE_UNIT_LABEL } from '@canopy/protocol';
import { ChoiceField } from '../primitives/Choice';
import { Notice, NoticeButton } from '../primitives/Notice';
import { TRY_AGAIN_LABEL } from '../primitives/useRetry';
import { Select, type SelectOption, FieldError } from '../primitives/Field';

export type AutomationPipelineRunIn = 'new_worktree' | 'task' | 'project';

export type AutomationPipelineProjectKind = 'code' | 'cowork';

export interface AutomationPipelineTaskOption {
  readonly id: string;
  readonly label: string;
}

export type AutomationPipelineTaskList =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | { readonly status: 'unavailable'; readonly message: string }
  | {
      readonly status: 'ready';
      readonly options: readonly AutomationPipelineTaskOption[];
    };

export const AUTOMATION_PIPELINE_PROJECT_FOLDER_HELPER =
  'Runs in the project folder without creating a task.';
export const AUTOMATION_PIPELINE_TASK_LOADING = 'Loading tasks…';
export const AUTOMATION_PIPELINE_TASK_LOAD_ERROR =
  'Couldn’t load tasks. Try again.';
export const AUTOMATION_PIPELINE_TASK_LOAD_ERROR_BESIDE_RETRY =
  'Couldn’t load tasks.';
export const AUTOMATION_PIPELINE_TASK_STALE =
  'This task is no longer available. Choose another task.';

const UNAVAILABLE_TASK_LABEL = 'Unavailable task';

export function automationPipelineRunInOptions(
  projectKind: AutomationPipelineProjectKind,
): ReadonlyArray<{ value: AutomationPipelineRunIn; label: string }> {
  return projectKind === 'cowork'
    ? [
        { value: 'project', label: 'Project folder' },
        { value: 'task', label: 'Existing task' },
      ]
    : [
        { value: 'new_worktree', label: `New ${WORKTREE_UNIT_LABEL} each run` },
        { value: 'task', label: `Existing ${WORKTREE_UNIT_LABEL}` },
        { value: 'project', label: 'Project folder' },
      ];
}

export function isAutomationPipelineTaskStale(
  taskId: string,
  tasks: AutomationPipelineTaskList,
): boolean {
  return (
    taskId !== '' &&
    tasks.status === 'ready' &&
    !tasks.options.some((option) => option.id === taskId)
  );
}

export interface AutomationPipelineTaskFieldProps {
  readonly projectKind: AutomationPipelineProjectKind;
  readonly taskId: string;
  readonly tasks: AutomationPipelineTaskList;
  readonly onTaskChange: (taskId: string) => void;
  readonly onRetryTasks?: () => void;
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}

export function AutomationPipelineTaskField({
  projectKind,
  taskId,
  tasks,
  onTaskChange,
  onRetryTasks,
  disabled = false,
  testIdPrefix,
}: AutomationPipelineTaskFieldProps): JSX.Element {
  const taskLabelId = useId();
  const stale = isAutomationPipelineTaskStale(taskId, tasks);
  const taskOptions: SelectOption[] =
    tasks.status === 'ready'
      ? [
          ...tasks.options.map((option) => ({
            value: option.id,
            label: option.label,
            maskInReplay: true,
          })),
          ...(stale
            ? [{ value: taskId, label: UNAVAILABLE_TASK_LABEL, disabled: true }]
            : []),
        ]
      : [];
  return (
    <div className="flex flex-col gap-1 text-xs fg-secondary">
      <span id={taskLabelId}>
        {projectKind === 'cowork' ? 'Task' : WORKTREE_UNIT_LABEL}
      </span>
      {tasks.status === 'loading' && (
        <p
          className="text-xs fg-secondary"
          data-testid={`${testIdPrefix}-task-loading`}
        >
          {AUTOMATION_PIPELINE_TASK_LOADING}
        </p>
      )}
      {tasks.status === 'error' && (
        <Notice
          errorSource="automation-pipeline-task-field-on-retry-tasks"
          intent="destructive"
          data-testid={`${testIdPrefix}-task-error`}
          actions={
            onRetryTasks ? (
              <NoticeButton
                disabled={disabled}
                onClick={onRetryTasks}
                data-testid={`${testIdPrefix}-task-retry`}
              >
                {TRY_AGAIN_LABEL}
              </NoticeButton>
            ) : undefined
          }
        >
          {onRetryTasks
            ? AUTOMATION_PIPELINE_TASK_LOAD_ERROR_BESIDE_RETRY
            : AUTOMATION_PIPELINE_TASK_LOAD_ERROR}
        </Notice>
      )}
      {tasks.status === 'unavailable' && (
        <p
          className="text-xs fg-secondary"
          data-testid={`${testIdPrefix}-task-unavailable`}
        >
          {tasks.message}
        </p>
      )}
      {tasks.status === 'ready' && (
        <Select
          options={taskOptions}
          value={taskId === '' ? null : taskId}
          onValueChange={onTaskChange}
          placeholder={
            tasks.options.length === 0 ? 'No tasks available' : 'Select a task'
          }
          disabled={disabled || tasks.options.length === 0}
          aria-labelledby={taskLabelId}
          data-testid={`${testIdPrefix}-task`}
        />
      )}
      {stale && (
        <FieldError
          id={`${testIdPrefix}-task-stale`}
          announce
          data-testid={`${testIdPrefix}-task-stale`}
        >
          {AUTOMATION_PIPELINE_TASK_STALE}
        </FieldError>
      )}
    </div>
  );
}

export interface AutomationPipelineTargetFieldsProps extends AutomationPipelineTaskFieldProps {
  readonly value: AutomationPipelineRunIn;
  readonly onChange: (next: AutomationPipelineRunIn) => void;
}

export function AutomationPipelineTargetFields({
  value,
  onChange,
  ...taskField
}: AutomationPipelineTargetFieldsProps): JSX.Element {
  const { projectKind, disabled = false, testIdPrefix } = taskField;
  const runInLabelId = useId();
  const options = automationPipelineRunInOptions(projectKind);
  return (
    <div
      className="flex flex-col gap-3"
      data-testid={`${testIdPrefix}-pipeline-target`}
    >
      <div
        role="radiogroup"
        aria-labelledby={runInLabelId}
        className="flex flex-col gap-1.5 text-xs fg-secondary"
        data-testid={`${testIdPrefix}-pipeline-run-in`}
      >
        <span id={runInLabelId}>Run in</span>
        {options.map((option) => (
          <ChoiceField
            key={option.value}
            kind="radio"
            label={option.label}
            name={`${runInLabelId}-run-in`}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            onChange={(): void => onChange(option.value)}
            data-testid={`${testIdPrefix}-pipeline-run-in-${option.value}`}
          />
        ))}
        {value === 'project' && (
          <p
            className="text-xs fg-secondary"
            data-testid={`${testIdPrefix}-pipeline-project-helper`}
          >
            {AUTOMATION_PIPELINE_PROJECT_FOLDER_HELPER}
          </p>
        )}
      </div>
      {value === 'task' && <AutomationPipelineTaskField {...taskField} />}
    </div>
  );
}
