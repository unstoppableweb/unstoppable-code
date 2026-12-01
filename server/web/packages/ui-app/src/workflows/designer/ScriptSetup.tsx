'use client';

import type { JSX, ReactNode } from 'react';
import {
  Disclosure,
  Divider,
  FormField,
  Select,
  Stack,
  TextArea,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { useParkedSetupDrafts, useSetupDraft } from './AskAnAgentSetup';
import {
  SCRIPT_SETUP_REFUSALS,
  scriptWorkingDirectoryProblem,
  type ScriptSetupFields,
} from './script-setup';
import { usePendingWorkflowField } from './WorkflowStepSettings';

export interface ScriptSetupProps {
  readonly fields: ScriptSetupFields;
  /** Writes one field: `undefined` removes a shell or working directory. */
  readonly onFieldChange: (
    key: keyof ScriptSetupFields,
    value: string | undefined,
  ) => void;
  /** The shells the executor runs, as the host labels them. */
  readonly shells: readonly {
    readonly value: string;
    readonly label: string;
  }[];
  /** What a step with no shell runs with (the job's or workflow's default). */
  readonly defaultShellLabel: string;
  /** The step, as it is now: a working directory draft is kept for it. */
  readonly draftKey?: object;
  /** The step's type and other step fields, under the script. */
  readonly action?: ReactNode;
  readonly readonly?: boolean;
}

const DEFAULT_SHELL = '__default__';
const CUSTOM_SHELL = '__custom__';

/**
 * Setup for a script step (CAN-7836 phase 05): what it runs with, the
 * script in a code-style box, and its working directory. A working
 * directory the executor would refuse (an absolute path) waits here with the
 * reason and holds a save.
 */
export function ScriptSetup({
  fields,
  onFieldChange,
  shells,
  defaultShellLabel,
  draftKey,
  action,
  readonly = false,
}: ScriptSetupProps): JSX.Element {
  const [directoryDraft, setDirectoryDraft] = useSetupDraft(
    draftKey,
    'formDrafts',
  );
  const draft = directoryDraft?.working_directory;
  // An empty script isn't one the workflow can save: it shows the reason,
  // still a script step. It's already in the workflow, not a draft, so it
  // doesn't hold other views (YAML is where it can be fixed too): the
  // editor's save refuses it, from the workflow itself, whatever card is
  // open.
  const runEmpty = (fields.run ?? '') === '';
  useParkedSetupDrafts(
    draftKey,
    (drafts) => drafts.formDrafts?.working_directory !== undefined,
  );
  usePendingWorkflowField(draft !== undefined);
  const problem =
    draft === undefined ? null : scriptWorkingDirectoryProblem(draft);
  const shell = fields.shell ?? '';
  // A shell the list doesn't name (a path, maybe) is a fixed choice here,
  // with its authored text shown masked beneath.
  const unlisted =
    shell !== '' && !shells.some((option) => option.value === shell);
  const options = [
    { value: DEFAULT_SHELL, label: defaultShellLabel },
    ...shells,
    ...(unlisted ? [{ value: CUSTOM_SHELL, label: 'Custom shell' }] : []),
  ];

  return (
    <Stack gap="section" data-testid="script-setup">
      <FormField label="Runs with">
        {(control) => (
          <Select
            {...control}
            value={
              shell === '' ? DEFAULT_SHELL : unlisted ? CUSTOM_SHELL : shell
            }
            disabled={readonly}
            data-testid="script-setup-shell"
            options={options}
            onValueChange={(value): void => {
              if (value === CUSTOM_SHELL) return;
              onFieldChange(
                'shell',
                value === DEFAULT_SHELL ? undefined : value,
              );
            }}
          />
        )}
      </FormField>
      {unlisted ? (
        <span className="text-xs text-pretty fg-tertiary">
          Runs with {/* Authored: never recorded. */}
          <span className={REPLAY_MASK_CLASS}>{shell}</span>.
        </span>
      ) : null}
      <FormField
        label="Script"
        error={runEmpty ? SCRIPT_SETUP_REFUSALS.runEmpty : undefined}
      >
        {(control) => (
          <TextArea
            {...control}
            mono
            rows={10}
            spellCheck={false}
            value={fields.run ?? ''}
            placeholder="echo 'hello world'"
            disabled={readonly}
            data-testid="script-setup-run"
            data-workflow-field-unsaved={runEmpty ? '' : undefined}
            onChange={(event): void => onFieldChange('run', event.target.value)}
          />
        )}
      </FormField>
      <FormField
        label="Working directory"
        description="Relative to where the step runs. Blank uses the job’s or workflow’s, if one is set; . is where the step runs."
        error={
          problem === null ? undefined : (
            <span className={REPLAY_BLOCK_CLASS}>{problem}</span>
          )
        }
      >
        {(control) => (
          <TextInput
            {...control}
            mono
            value={draft ?? fields.working_directory ?? ''}
            placeholder="packages/core"
            disabled={readonly}
            data-testid="script-setup-working-directory"
            data-workflow-field-unsaved={draft !== undefined ? '' : undefined}
            onChange={(event): void => {
              const text = event.target.value;
              // An absolute path waits here; any other is written at once.
              if (scriptWorkingDirectoryProblem(text) !== null) {
                setDirectoryDraft({ working_directory: text });
                return;
              }
              setDirectoryDraft(null);
              onFieldChange('working_directory', text);
            }}
          />
        )}
      </FormField>
      {action !== undefined ? (
        <>
          <Divider />
          <Disclosure label="Step type" dataTestId="script-setup-action">
            {action}
          </Disclosure>
        </>
      ) : null}
    </Stack>
  );
}
