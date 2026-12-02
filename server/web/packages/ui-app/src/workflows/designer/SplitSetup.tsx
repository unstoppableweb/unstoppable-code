'use client';

import { useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  FormField,
  Heading,
  Notice,
  Stack,
  TextArea,
  TextInput,
} from '@canopy/ui-shared/components';
import { PlusIcon, TrashIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  useParkedSetupDrafts,
  useSetupDraft,
  type SplitPathNameDraft,
} from './AskAnAgentSetup';
import { usePendingWorkflowField } from './WorkflowStepSettings';

export interface SplitSetupPath {
  readonly jobId: string;
  readonly label: string;
}

/** The router inputs Split Setup edits. */
export type SplitSetupField = 'text' | 'criteria' | 'model' | 'system_prompt';

/**
 * A router input as the host reads it: unset, text (as the executor passes
 * it to the action), or held, a value its field can't show and write back.
 */
export type SplitSetupValue =
  | { readonly kind: 'unset' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'held'; readonly text: string };

export interface SplitSetupProps {
  /** Each router input Setup edits, as the host reads it. */
  readonly fields: Readonly<Record<SplitSetupField, SplitSetupValue>>;
  /** The router reads `text_file` in place of `text`: Decide on is read-only. */
  readonly fromFile: boolean;
  readonly paths: readonly SplitSetupPath[];
  /** Neither `text` nor `text_file`: a hint, never a save error. */
  readonly missingInput: boolean;
  /**
   * Writes one router input as typed (`undefined` removes it). The host
   * writes only that key, and nothing when it reads the same.
   */
  readonly onFieldChange: (
    key: SplitSetupField,
    value: string | undefined,
  ) => void;
  /** Renames a path's route and guard together; returns why it was refused. */
  readonly onRenamePath: (pathJobId: string, label: string) => string | null;
  readonly onAddPath: () => void;
  /** Removes a path; whether it was removed (the split can refuse). */
  readonly onRemovePath: (pathJobId: string) => boolean;
  /** The host's model picker (a model ID, or `undefined` for the default). */
  readonly renderModelPicker: (props: {
    readonly model: string | undefined;
    readonly select: (model: string | undefined) => void;
    readonly defaultLabel: string;
    readonly disabled: boolean;
  }) => ReactNode;
  /**
   * Why the router can't run a model, as the host knows it (Codex with an
   * authored `permission_preset: none`), or null. A refused pick isn't
   * written, and a stored one shows the reason.
   */
  readonly modelProblem?: (model: string) => string | null;
  /** The router step: refused path names are kept for it across a card switch. */
  readonly draftKey?: object;
  readonly readonly?: boolean;
}

/** What a field shows for a value it can't show and write back. */
function HeldValue({ text }: { readonly text: string }): JSX.Element {
  return (
    <span className="text-xs text-pretty fg-tertiary">
      {text.trim() === '' ? (
        'Set to an empty value, which only YAML can change.'
      ) : (
        <>
          Set to {/* Authored: never recorded. */}
          <span className={REPLAY_BLOCK_CLASS}>{text}</span>, which only YAML
          can change.
        </>
      )}
    </span>
  );
}

/**
 * Setup for a split the Designer draws as paths (CAN-7836 phase 06): what
 * the router decides on and how, its paths, the model that decides and any
 * extra guidance. The router's `routes`, action and ID change only through
 * the path edits, so routes and guards stay in step. A path name the split
 * refuses waits here with the reason and holds a save.
 */
export function SplitSetup({
  fields,
  fromFile,
  paths,
  missingInput,
  onFieldChange,
  onRenamePath,
  onAddPath,
  onRemovePath,
  renderModelPicker,
  modelProblem,
  draftKey,
  readonly = false,
}: SplitSetupProps): JSX.Element {
  // A model the router can't run, picked just now: never written.
  const [modelRefusal, setModelRefusal] = useState<string | null>(null);
  const [nameDrafts, setNameDrafts] = useSetupDraft(draftKey, 'pathNames');
  // A draft for a path that's gone, or whose name changed elsewhere (undo),
  // no longer applies.
  const liveDrafts = paths.flatMap((path): [string, SplitPathNameDraft][] => {
    const draft = nameDrafts?.[path.jobId];
    return draft !== undefined &&
      Object.prototype.hasOwnProperty.call(nameDrafts, path.jobId) &&
      draft.base === path.label
      ? [[path.jobId, draft]]
      : [];
  });
  const drafts = Object.fromEntries(liveDrafts);
  // Only a draft for a path still shown, under the name it was typed
  // over, holds a save.
  useParkedSetupDrafts(draftKey, (stored) =>
    paths.some((path) => {
      const kept = stored.pathNames;
      return (
        kept !== undefined &&
        Object.prototype.hasOwnProperty.call(kept, path.jobId) &&
        kept[path.jobId]?.base === path.label
      );
    }),
  );
  usePendingWorkflowField(liveDrafts.length > 0);
  const setDraft = (jobId: string, draft: SplitPathNameDraft | null): void => {
    const next = liveDrafts.filter(([id]) => id !== jobId);
    if (draft !== null) next.push([jobId, draft]);
    setNameDrafts(next.length > 0 ? Object.fromEntries(next) : null);
  };
  const textField = (
    key: SplitSetupField,
    label: string,
    description: string,
    disabled: boolean,
  ): JSX.Element => {
    const value = fields[key];
    // The ids the split panel had, which the core-flow spec drives.
    const testId = `split-panel-${key}`;
    return (
      <FormField label={label} description={description}>
        {(control) =>
          value.kind === 'held' ? (
            <HeldValue text={value.text} />
          ) : (
            <TextArea
              {...control}
              rows={3}
              value={value.kind === 'text' ? value.text : ''}
              disabled={readonly || disabled}
              data-testid={testId}
              onChange={(event): void => onFieldChange(key, event.target.value)}
            />
          )
        }
      </FormField>
    );
  };
  const model = fields.model;
  const storedModelProblem =
    model.kind === 'text' && model.text.trim() !== ''
      ? (modelProblem?.(model.text) ?? null)
      : null;
  const modelError = modelRefusal ?? storedModelProblem;
  return (
    <Stack gap="section" data-testid="split-setup">
      {fromFile ? (
        <Notice intent="neutral" role="none">
          This split reads what it decides on from a file. Change it in YAML.
        </Notice>
      ) : null}
      {missingInput ? (
        <Notice intent="attention" role="none">
          Choose what to decide on. The split fails when it runs without it.
        </Notice>
      ) : null}
      {textField(
        'text',
        'Decide on',
        'The text the split reads to choose a path. It can use step outputs, such as ${{ steps.<id>.outputs.<name> }}.',
        fromFile,
      )}
      {textField(
        'criteria',
        'How to choose (optional)',
        'What makes each path the right one.',
        false,
      )}
      <Stack gap="inline">
        <Heading level={4} variant="label">
          Paths
        </Heading>
        {paths.map((path, index) => {
          const number = index + 1;
          const draft = Object.prototype.hasOwnProperty.call(drafts, path.jobId)
            ? drafts[path.jobId]
            : undefined;
          return (
            <FormField
              key={path.jobId}
              label={`Path ${String(number)}`}
              error={
                draft === undefined ? undefined : (
                  // It can quote an authored name: never recorded.
                  <span className={REPLAY_BLOCK_CLASS}>{draft.reason}</span>
                )
              }
            >
              {(control) => (
                <div className="flex items-center gap-2">
                  <TextInput
                    {...control}
                    value={draft?.text ?? path.label}
                    disabled={readonly}
                    data-testid="split-panel-path-name"
                    data-workflow-field-unsaved={
                      draft !== undefined ? '' : undefined
                    }
                    onChange={(event): void => {
                      const text = event.target.value;
                      // Typed back to the name it has: nothing to write.
                      if (text === path.label) {
                        setDraft(path.jobId, null);
                        return;
                      }
                      const refused = onRenamePath(path.jobId, text);
                      if (refused === null) {
                        setDraft(path.jobId, null);
                        return;
                      }
                      // Refused text waits here, with the path keeping
                      // the name it has, which is the one a save writes.
                      setDraft(path.jobId, {
                        text,
                        base: path.label,
                        reason: `${refused} The path keeps its name.`,
                      });
                    }}
                  />
                  {paths.length > 2 && !readonly ? (
                    <Button
                      variant="ghost"
                      size="compact"
                      iconOnly
                      aria-label={`Remove path ${String(number)}`}
                      data-testid="split-panel-remove-path"
                      onClick={(): void => {
                        // Its draft goes only once the path does.
                        if (onRemovePath(path.jobId))
                          setDraft(path.jobId, null);
                      }}
                    >
                      <TrashIcon size="sm" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              )}
            </FormField>
          );
        })}
        {readonly ? null : (
          <Button
            className="self-start"
            variant="secondary"
            size="compact"
            data-testid="split-panel-add-path"
            onClick={onAddPath}
          >
            <PlusIcon size="sm" aria-hidden="true" />
            Add path
          </Button>
        )}
      </Stack>
      <FormField
        label="Deciding model"
        description="The model that reads the text and chooses a path."
        error={modelError ?? undefined}
      >
        {() =>
          model.kind === 'held' ? (
            <HeldValue text={model.text} />
          ) : (
            <div data-testid="split-panel-model">
              {renderModelPicker({
                model:
                  model.kind === 'text' && model.text !== ''
                    ? model.text
                    : undefined,
                defaultLabel: 'Default model',
                disabled: readonly,
                select: (next): void => {
                  const refused =
                    next === undefined ? null : (modelProblem?.(next) ?? null);
                  setModelRefusal(refused);
                  if (refused === null) onFieldChange('model', next);
                },
              })}
            </div>
          )
        }
      </FormField>
      {textField(
        'system_prompt',
        'Extra guidance (optional)',
        'Added to the deciding model’s instructions.',
        false,
      )}
    </Stack>
  );
}
