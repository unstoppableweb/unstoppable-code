'use client';

import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  Button,
  Disclosure,
  Divider,
  FormField,
  Select,
  Stack,
  TextArea,
  TextInput,
  ThinkingLevelControl,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  sameWorkflowStepInputs,
  setWorkflowStepInput,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';
import {
  readStartChatMessageFromFile,
  readStartChatSetup,
  setStartChatLiteral,
  setStartChatMessageFile,
  setStartChatModel,
  setStartChatPlace,
  setStartChatRunIn,
  startChatSeedsNewChat,
  startChatSettingsConflicts,
  START_CHAT_REFUSALS,
  START_CHAT_APPROVAL_MODES,
  writeStartChatMessageHere,
  type StartChatChatSettings,
  type StartChatEdit,
  type StartChatPlace,
  type StartChatSetupModel,
  type StartChatValue,
} from './start-chat-setup';
import { usePendingWorkflowField } from './WorkflowStepSettings';
import { useParkedSetupDrafts, useSetupDraft } from './AskAnAgentSetup';

export interface StartChatPostsToProps {
  readonly setup: StartChatSetupModel;
  readonly setPlace: (place: StartChatPlace) => boolean;
  readonly reportError: (error: string | null) => void;
  readonly choosingChat: boolean;
  readonly disabled: boolean;
}

export interface StartChatSetupProps {
  readonly inputs: WorkflowStepInputs;
  readonly onInputsChange: (
    next: Record<string, WorkflowStepInputValue>,
  ) => void;
  readonly renderPostsTo: (props: StartChatPostsToProps) => ReactNode;
  readonly renderModelPicker: (props: {
    readonly model: string | undefined;
    readonly select: (model: string | undefined) => void;
    readonly disabled: boolean;
  }) => ReactNode;
  readonly thinkingLevels: readonly ThinkingLevel[];
  readonly moreInputs: ReactNode;
  readonly moreInputsCount: number;
  readonly action?: ReactNode;
  readonly readonly?: boolean;
  readonly heldInputs?: ReadonlySet<string>;
  readonly draftKey?: object;
  readonly literalApplies?: boolean;
  readonly chatSettings?: StartChatChatSettings;
  readonly chatSettingsPending?: boolean;
  readonly runsOnClaude?: (model: string) => boolean | undefined;
  readonly modelAliases?: readonly string[];
}

const RUN_IN_DEFAULT = '__default__';
const APPROVAL_DEFAULT = '__default__';
const PLAN_DEFAULT = '__default__';
const MODEL_FROM_PICKER = '__model__';
const MODEL_ALIAS_PREFIX = 'alias:';

function expressionNote(value: StartChatValue): ReactNode {
  if (value.kind !== 'expression') return null;
  return (
    <span className="text-xs text-pretty fg-tertiary">
      Set by <span className={REPLAY_BLOCK_CLASS}>{value.text}</span>, which
      only More inputs can change.
    </span>
  );
}

export function StartChatSetup({
  inputs,
  onInputsChange,
  renderPostsTo,
  renderModelPicker,
  thinkingLevels,
  moreInputs,
  moreInputsCount,
  action,
  readonly = false,
  heldInputs,
  draftKey,
  literalApplies = true,
  chatSettings,
  chatSettingsPending = false,
  runsOnClaude,
  modelAliases = [],
}: StartChatSetupProps): JSX.Element {
  const settingsLocked = readonly || chatSettingsPending;
  useParkedSetupDrafts(
    draftKey,
    (drafts) =>
      drafts.placeDraft !== undefined ||
      drafts.choosingChat !== undefined ||
      (drafts.messageFile !== undefined && drafts.messageFile.trim() !== ''),
  );
  const setup = readStartChatSetup(inputs, heldInputs);
  const [postsToError, setPostsToError] = useState<string | null>(null);
  const [messageError, setMessageError] = useState<string | null>(null);
  const [choosingDraft, setChoosingDraft] = useSetupDraft(
    draftKey,
    'choosingChat',
  );
  const choosingChat = choosingDraft === true;
  const setChoosingChat = (choosing: boolean): void =>
    setChoosingDraft(choosing ? true : null);
  const choosingPending = choosingChat && setup.runIn.kind !== 'existing';
  usePendingWorkflowField(choosingPending);
  const named = setup.runIn.kind === 'existing';
  useEffect(() => {
    if (named && choosingChat) setChoosingChat(false);
  });
  const [switchingSource, setSwitchingSource] = useState(false);

  const commit = (next: Record<string, WorkflowStepInputValue>): void => {
    if (!sameWorkflowStepInputs(next, inputs)) onInputsChange(next);
  };
  const apply = (
    edit: StartChatEdit,
    setError: (error: string | null) => void,
  ): boolean => {
    if (!edit.ok) {
      setError(edit.reason);
      return false;
    }
    setError(null);
    commit(edit.inputs);
    return true;
  };
  const set = (key: string, value: WorkflowStepInputValue | undefined): void =>
    commit(setWorkflowStepInput(inputs, key, value));
  const [planError, setPlanError] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const checked = (edit: StartChatEdit): StartChatEdit => {
    if (!edit.ok || chatSettings === undefined) return edit;
    if (setup.runIn.kind !== 'existing') return edit;
    const before = new Set(startChatSettingsConflicts(inputs, chatSettings));
    const added = startChatSettingsConflicts(edit.inputs, chatSettings).find(
      (setting) => !before.has(setting),
    );
    return added === undefined
      ? edit
      : { ok: false, reason: START_CHAT_REFUSALS.settingsConflict(added) };
  };
  const setSetting = (
    key: string,
    value: WorkflowStepInputValue | undefined,
    setError: (error: string | null) => void,
  ): void =>
    void apply(
      checked({ ok: true, inputs: setWorkflowStepInput(inputs, key, value) }),
      setError,
    );

  const runInValue =
    setup.runIn.kind === 'default'
      ? choosingChat
        ? 'existing'
        : RUN_IN_DEFAULT
      : setup.runIn.kind === 'new' && choosingChat
        ? 'existing'
        : setup.runIn.kind;
  const runInOptions = [
    {
      value: RUN_IN_DEFAULT,
      label: startChatSeedsNewChat(inputs)
        ? 'A new chat'
        : setup.runIn.kind === 'default' && setup.runIn.reusesEmpty
          ? 'The task’s empty chat, or a new one that replaces it on scheduled runs'
          : 'The task’s empty chat, or a new one',
    },
    { value: 'new', label: 'New chat each run' },
    { value: 'existing', label: 'Existing chat' },
  ];

  const model = setup.model.kind === 'value' ? setup.model.value : undefined;
  const [pickingModel, setPickingModel] = useState(false);
  const aliasIndex = model === undefined ? -1 : modelAliases.indexOf(model);
  const showsAlias = aliasIndex >= 0 && !pickingModel;
  const selectModel = (next: string | undefined): void => {
    if (
      apply(
        checked(setStartChatModel(inputs, next, runsOnClaude)),
        setMessageError,
      )
    )
      setPickingModel(false);
  };
  const thinking = setup.thinking.kind === 'value' ? setup.thinking.value : '';
  const planValue =
    setup.planMode.kind === 'value'
      ? setup.planMode.value.toLowerCase()
      : PLAN_DEFAULT;
  const plan =
    planValue === 'true' || planValue === 'false' ? planValue : PLAN_DEFAULT;
  const approval =
    setup.approvalMode.kind === 'value'
      ? setup.approvalMode.value
      : APPROVAL_DEFAULT;

  return (
    <Stack gap="section" data-testid="start-chat-setup">
      <FormField
        label="Posts to"
        error={
          postsToError === null ? undefined : (
            <span className={REPLAY_BLOCK_CLASS}>{postsToError}</span>
          )
        }
      >
        {() => (
          <Stack gap="inline">
            {renderPostsTo({
              setup,
              setPlace: (place): boolean => {
                const took = apply(
                  setStartChatPlace(inputs, place),
                  setPostsToError,
                );
                if (took && place.chat !== undefined) setChoosingChat(false);
                return took;
              },
              reportError: setPostsToError,
              choosingChat: choosingChat || setup.runIn.kind === 'existing',
              disabled: readonly,
            })}
            {setup.runIn.kind === 'expression' ? (
              expressionNote({ kind: 'expression', text: setup.runIn.text })
            ) : (
              <div
                data-workflow-field-unsaved={choosingPending ? '' : undefined}
              >
                <Select
                  aria-label="Run in"
                  value={runInValue}
                  disabled={readonly}
                  data-testid="start-chat-setup-run-in"
                  options={runInOptions}
                  onValueChange={(value): void => {
                    if (value === 'existing') {
                      if (setup.runIn.kind !== 'existing')
                        setChoosingChat(true);
                      return;
                    }
                    const kind = value === 'new' ? 'new' : 'default';
                    if (setup.runIn.kind === kind) {
                      setPostsToError(null);
                      setChoosingChat(false);
                      return;
                    }
                    if (
                      apply(
                        setStartChatRunIn(inputs, { kind }),
                        setPostsToError,
                      )
                    )
                      setChoosingChat(false);
                  }}
                />
              </div>
            )}
          </Stack>
        )}
      </FormField>

      <MessageField
        setup={setup}
        disabled={readonly}
        error={messageError}
        switching={switchingSource}
        onSwitching={setSwitchingSource}
        onText={(text): void => set('text', text)}
        draftKey={draftKey}
        literalApplies={literalApplies}
        onFile={(file): boolean =>
          apply(setStartChatMessageFile(inputs, file), setMessageError)
        }
        onWriteHere={(text): boolean =>
          apply(writeStartChatMessageHere(inputs, text), setMessageError)
        }
        onReadFromFile={(file): boolean =>
          apply(readStartChatMessageFromFile(inputs, file), setMessageError)
        }
        onLiteral={(literal): void =>
          void apply(setStartChatLiteral(inputs, literal), setMessageError)
        }
        toolbar={
          <div
            className="flex flex-wrap items-center gap-2"
            data-testid="start-chat-setup-model"
          >
            {setup.model.kind === 'expression' ? (
              expressionNote(setup.model)
            ) : (
              <>
                {modelAliases.length > 0 ? (
                  <Select
                    aria-label="How the model is named"
                    blockLabelsInReplay
                    value={
                      showsAlias
                        ? `${MODEL_ALIAS_PREFIX}${String(aliasIndex)}`
                        : MODEL_FROM_PICKER
                    }
                    disabled={settingsLocked}
                    data-testid="start-chat-setup-model-source"
                    options={[
                      { value: MODEL_FROM_PICKER, label: 'A model' },
                      ...modelAliases.map((id, index) => ({
                        value: `${MODEL_ALIAS_PREFIX}${String(index)}`,
                        label: id,
                      })),
                    ]}
                    onValueChange={(value): void => {
                      if (value === MODEL_FROM_PICKER) {
                        setPickingModel(true);
                        return;
                      }
                      const chosen =
                        modelAliases[
                          Number(value.slice(MODEL_ALIAS_PREFIX.length))
                        ];
                      if (chosen !== undefined) selectModel(chosen);
                    }}
                  />
                ) : null}
                {showsAlias
                  ? null
                  : renderModelPicker({
                      model: aliasIndex >= 0 ? undefined : model,
                      disabled: settingsLocked,
                      select: selectModel,
                    })}
              </>
            )}
            {setup.thinking.kind === 'expression' ? (
              expressionNote(setup.thinking)
            ) : (
              <ThinkingLevelControl
                variant="capsule"
                includeLow
                allowWorkspaceDefault
                disabled={settingsLocked}
                testId="start-chat-setup-thinking"
                value={
                  thinking === ''
                    ? undefined
                    : thinkingLevels.find((level) => level === thinking)
                }
                supportedLevels={thinkingLevels}
                onChange={(level): void =>
                  setSetting('thinking_effort', level, setMessageError)
                }
              />
            )}
          </div>
        }
      />

      <FormField
        label="Plan first"
        description="The agent proposes a plan before it changes anything."
        error={
          planError === null ? undefined : (
            <span className={REPLAY_BLOCK_CLASS}>{planError}</span>
          )
        }
      >
        {(control) =>
          setup.planMode.kind === 'expression' ? (
            expressionNote(setup.planMode)
          ) : (
            <Select
              {...control}
              value={plan}
              disabled={settingsLocked}
              data-testid="start-chat-setup-plan"
              options={[
                { value: PLAN_DEFAULT, label: 'The chat’s default' },
                { value: 'true', label: 'On' },
                { value: 'false', label: 'Off' },
              ]}
              onValueChange={(value): void =>
                setSetting(
                  'plan_mode',
                  value === PLAN_DEFAULT ? undefined : value,
                  setPlanError,
                )
              }
            />
          )
        }
      </FormField>

      <FormField
        label="Approvals"
        error={
          approvalError === null ? undefined : (
            <span className={REPLAY_BLOCK_CLASS}>{approvalError}</span>
          )
        }
      >
        {(control) =>
          setup.approvalMode.kind === 'expression' ? (
            expressionNote(setup.approvalMode)
          ) : (
            <Select
              {...control}
              value={approval}
              disabled={settingsLocked}
              data-testid="start-chat-setup-approval"
              options={[
                { value: APPROVAL_DEFAULT, label: 'The chat’s default' },
                ...START_CHAT_APPROVAL_MODES.map((mode) => ({
                  value: mode,
                  label:
                    mode === 'ask'
                      ? 'Ask first'
                      : mode === 'auto'
                        ? 'Auto'
                        : 'Full access',
                })),
              ]}
              onValueChange={(value): void =>
                setSetting(
                  'approval_mode',
                  value === APPROVAL_DEFAULT ? undefined : value,
                  setApprovalError,
                )
              }
            />
          )
        }
      </FormField>

      <Divider />
      <div className="flex flex-col gap-1">
        <Disclosure
          label="More inputs"
          hint={
            moreInputsCount === 0
              ? 'None set'
              : `${String(moreInputsCount)} set`
          }
          dataTestId="start-chat-setup-more"
        >
          {moreInputs}
        </Disclosure>
        {action !== undefined ? (
          <Disclosure label="Action" dataTestId="start-chat-setup-action">
            {action}
          </Disclosure>
        ) : null}
      </div>
    </Stack>
  );
}

function MessageField({
  setup,
  draftKey,
  literalApplies,
  disabled,
  error,
  switching,
  onSwitching,
  onText,
  onFile,
  onWriteHere,
  onReadFromFile,
  onLiteral,
  toolbar,
}: {
  readonly setup: StartChatSetupModel;
  readonly draftKey: object | undefined;
  readonly literalApplies: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly switching: boolean;
  readonly onSwitching: (switching: boolean) => void;
  readonly onText: (text: string) => void;
  readonly onFile: (file: string) => boolean;
  readonly onWriteHere: (text: string) => boolean;
  readonly onReadFromFile: (file: string) => boolean;
  readonly onLiteral: (literal: boolean) => void;
  readonly toolbar: ReactNode;
}): JSX.Element {
  const fromFile = setup.messageSource === 'file';
  const [fileText, setFileText] = useSetupDraft(draftKey, 'messageFile');
  const switchingNow = switching || (!fromFile && fileText !== null);
  const shownFile = fileText ?? setup.textFile;
  const fileDirty = fileText !== null && fileText.trim() !== '';
  usePendingWorkflowField(fileDirty);
  const commitFile = (): void => {
    if (fileText === null) return;
    const file = fileText.trim();
    if (file === '' || file === setup.textFile) {
      setFileText(null);
      return;
    }
    if (!(fromFile ? onFile(file) : onReadFromFile(file))) return;
    setFileText(null);
    onSwitching(false);
  };
  const errorNode =
    error === null ? undefined : (
      <span className={REPLAY_BLOCK_CLASS}>{error}</span>
    );
  const showsFileBox = fromFile !== switchingNow;

  return (
    <FormField
      label="Message"
      description={
        fromFile && !switchingNow
          ? 'The step sends the message in this file.'
          : undefined
      }
      error={errorNode}
    >
      {(control) => (
        <Stack gap="inline">
          {showsFileBox ? (
            <TextInput
              {...control}
              mono
              aria-label="Message file"
              value={shownFile}
              placeholder="path/to/message.md"
              disabled={disabled}
              data-testid="start-chat-setup-message-file"
              data-commit-on-blur={fromFile && fileDirty ? 'dirty' : ''}
              data-workflow-field-unsaved={fileDirty ? '' : undefined}
              onChange={(event): void => setFileText(event.target.value)}
              onBlur={fromFile ? commitFile : undefined}
              onKeyDown={(event): void => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                commitFile();
              }}
            />
          ) : (
            <TextArea
              {...control}
              rows={6}
              value={fromFile ? '' : setup.text}
              placeholder="What should the chat be sent?"
              disabled={disabled || setup.hasReferences}
              data-testid="start-chat-setup-message"
              onChange={(event): void => {
                const text = event.target.value;
                if (!fromFile) {
                  onText(text);
                  return;
                }
                if (text.trim() !== '' && onWriteHere(text)) onSwitching(false);
              }}
            />
          )}
          {toolbar}
          <div className="flex flex-wrap items-center gap-2">
            {switchingNow && !fromFile ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={disabled || !fileDirty}
                data-testid="start-chat-setup-use-file"
                onClick={commitFile}
              >
                Read it from this file
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="compact"
              disabled={disabled}
              data-testid="start-chat-setup-switch-source"
              onClick={(): void => {
                setFileText(null);
                onSwitching(!switchingNow);
              }}
            >
              {switchingNow
                ? fromFile
                  ? 'Keep reading the file'
                  : 'Keep writing it here'
                : fromFile
                  ? 'Write it here instead'
                  : 'Read it from a file'}
            </Button>
          </div>
          <div className="flex items-center justify-between gap-3 text-s fg-primary">
            <div className="flex min-w-0 flex-col">
              Send exactly as written
              <span className="text-xs text-pretty fg-tertiary">
                {setup.literal.kind === 'expression'
                  ? expressionNote(setup.literal)
                  : !literalApplies
                    ? 'Applies only when Uses is builtin/send-agent-message exactly.'
                    : fromFile
                      ? 'Applies only to a message written here.'
                      : 'Text like ${{ … }} is sent as typed, not filled in.'}
              </span>
            </div>
            <ToggleSwitch
              checked={
                literalApplies &&
                !fromFile &&
                setup.literal.kind === 'value' &&
                setup.literal.value.toLowerCase() === 'true'
              }
              label="Send exactly as written"
              disabled={
                disabled ||
                fromFile ||
                !literalApplies ||
                setup.literal.kind === 'expression'
              }
              dataTestId="start-chat-setup-literal"
              onChange={onLiteral}
            />
          </div>
          {setup.hasReferences ? (
            <span
              className="text-xs text-pretty fg-tertiary"
              data-testid="start-chat-setup-references"
            >
              The message has references into its text, so it’s edited with them
              in More inputs.
            </span>
          ) : null}
        </Stack>
      )}
    </FormField>
  );
}
