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

/** What the host's Posts to control gets: the step's place, and setters. */
export interface StartChatPostsToProps {
  readonly setup: StartChatSetupModel;
  /**
   * Posts to a place (a project, or the Orchestrator), its task and, for
   * Existing chat, a chat in that task with its saved settings, in one
   * edit. Returns whether the step took it; a refusal shows on the field.
   */
  readonly setPlace: (place: StartChatPlace) => boolean;
  /** Shows why a pick couldn't be used, or clears it. */
  readonly reportError: (error: string | null) => void;
  /** Existing chat is chosen and the host should offer the task's chats. */
  readonly choosingChat: boolean;
  readonly disabled: boolean;
}

export interface StartChatSetupProps {
  readonly inputs: WorkflowStepInputs;
  readonly onInputsChange: (
    next: Record<string, WorkflowStepInputValue>,
  ) => void;
  /** The host's project, task and chat pickers. */
  readonly renderPostsTo: (props: StartChatPostsToProps) => ReactNode;
  /** The host's model picker (a model ID, or `undefined` for the default). */
  readonly renderModelPicker: (props: {
    readonly model: string | undefined;
    readonly select: (model: string | undefined) => void;
    readonly disabled: boolean;
  }) => ReactNode;
  readonly thinkingLevels: readonly ThinkingLevel[];
  /** The key/value editor for every input this layout doesn't edit. */
  readonly moreInputs: ReactNode;
  readonly moreInputsCount: number;
  readonly action?: ReactNode;
  readonly readonly?: boolean;
  /**
   * Inputs More inputs edits for now: the ones that held an expression when
   * Setup opened. Their controls stay read-only until it opens again, so a
   * row being edited there never moves up here.
   */
  readonly heldInputs?: ReadonlySet<string>;
  /**
   * The step, as it is now: drafts not yet written (a message file, a place
   * waiting for its task) are kept for it across a card switch, and hold a
   * save until they're used or dropped.
   */
  readonly draftKey?: object;
  /**
   * Whether the executor keeps a literal message as written: it does only
   * for a step whose Uses is exactly `builtin/send-agent-message`.
   */
  readonly literalApplies?: boolean;
  /**
   * The saved settings of the chat the step posts to, when the host has
   * read them: a setting changed later is checked against them, as a pick
   * is.
   */
  readonly chatSettings?: StartChatChatSettings;
  /**
   * The saved settings of the chat the step posts to are still being read:
   * the settings that chat could refuse wait for them.
   */
  readonly chatSettingsPending?: boolean;
  /** Whether a model runs on Claude, as the host knows it. */
  readonly runsOnClaude?: (model: string) => boolean | undefined;
  /** The workflow's own model aliases, offered beside the picker. */
  readonly modelAliases?: readonly string[];
}

const RUN_IN_DEFAULT = '__default__';
const APPROVAL_DEFAULT = '__default__';
const PLAN_DEFAULT = '__default__';
/** The model choice that means a model from the host's picker. */
const MODEL_FROM_PICKER = '__model__';
/** Alias choices are `alias:<index>` in the aliases listed. */
const MODEL_ALIAS_PREFIX = 'alias:';

/** What a control shows for an expression it can't set. */
function expressionNote(value: StartChatValue): ReactNode {
  if (value.kind !== 'expression') return null;
  return (
    <span className="text-xs text-pretty fg-tertiary">
      Set by {/* Authored: never recorded. */}
      <span className={REPLAY_BLOCK_CLASS}>{value.text}</span>, which only More
      inputs can change.
    </span>
  );
}

/**
 * Setup for a Start chat step (`builtin/send-agent-message`, CAN-7836
 * phase 04): where the step posts (a project or the Orchestrator, then the
 * task), which chat it runs in, its message and the chat's settings, and
 * More inputs for every other input. Each control writes its own inputs, or
 * the keys it couples, in one edit.
 */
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
  // Approvals, plan, model and thinking wait for a chat's saved settings.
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
  // Existing chat chosen, before a chat is picked: the host offers them.
  // Kept for the step, so a card switch and back keeps a task waiting for
  // its chat.
  const [choosingDraft, setChoosingDraft] = useSetupDraft(
    draftKey,
    'choosingChat',
  );
  const choosingChat = choosingDraft === true;
  const setChoosingChat = (choosing: boolean): void =>
    setChoosingDraft(choosing ? true : null);
  // Until a chat is picked, the step still posts where it did: a save waits.
  const choosingPending = choosingChat && setup.runIn.kind !== 'existing';
  usePendingWorkflowField(choosingPending);
  // A chat named some other way (More inputs) ends the wait, so it never
  // holds a save once parked.
  const named = setup.runIn.kind === 'existing';
  useEffect(() => {
    if (named && choosingChat) setChoosingChat(false);
  });
  // "Write it here instead" or "Read it from a file" chosen, before the
  // first character: nothing changes until there's one.
  const [switchingSource, setSwitchingSource] = useState(false);

  // An edit that changes nothing writes nothing, so the draft stays clean.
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
  // A setting changed once a chat is picked: one that chat refuses (it runs
  // in its terminal) is refused now, as the pick would have been.
  // Only a conflict the edit adds counts, so settings that already differ
  // from the chat can be fixed one at a time.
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
  // The default is always offered, so a step can return to it.
  const runInOptions = [
    {
      value: RUN_IN_DEFAULT,
      // Labeled by what it does: a step that names no chat posts to the
      // task's empty chat when it has one, unless a setting the new chat is
      // seeded with means it starts one.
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
  // A workflow alias shows as itself; "A model" opens the picker, and the
  // step keeps its alias until a model is picked there.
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
  // Unset, the chat keeps its own: an existing chat may be in plan mode.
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
              // Decided when the step runs: More inputs edits it.
              expressionNote({ kind: 'expression', text: setup.runIn.text })
            ) : (
              <div
                // A blocked save opens Setup to Existing chat waiting here.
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
                      // Nothing changes until a chat is picked; a step that
                      // already posts to one has nothing to wait for.
                      if (setup.runIn.kind !== 'existing')
                        setChoosingChat(true);
                      return;
                    }
                    const kind = value === 'new' ? 'new' : 'default';
                    // Back to the kind the step already has changes nothing,
                    // so no switch is checked.
                    if (setup.runIn.kind === kind) {
                      setPostsToError(null);
                      setChoosingChat(false);
                      return;
                    }
                    // A refused switch leaves Existing chat chosen, with any
                    // task still waiting for its chat.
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
                    // Alias IDs are authored: replay blocks the labels,
                    // and each option's value is its place, not its ID.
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
            // Three choices, not a switch: off is written as `false`, so a
            // chat in plan mode leaves it, and the default keeps the chat's.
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
  /** The other source is chosen, before its first character. */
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
  // A file typed over the step's file is written when the box is left or
  // Enter is pressed. One typed for "Read it from a file" replaces the
  // message, so only Enter or "Read it from this file" writes it, and
  // "Keep writing it here" drops it.
  // Kept for the step, so a card switch and back shows it again.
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
              // A blocked save opens Setup to it.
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
              // References are offsets into the text: it's edited with them,
              // in More inputs.
              disabled={disabled || setup.hasReferences}
              data-testid="start-chat-setup-message"
              onChange={(event): void => {
                const text = event.target.value;
                if (!fromFile) {
                  onText(text);
                  return;
                }
                // Writing here switches from the file with the first
                // character; a blank box changes nothing.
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
