'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  Badge,
  Button,
  ChoiceField,
  Disclosure,
  Divider,
  FieldError,
  FormField,
  Heading,
  Select,
  SegmentedControl,
  Stack,
  Surface,
  TextArea,
  TextInput,
  ThinkingLevelControl,
  ToggleSwitch,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { CloseIcon, PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ASK_AN_AGENT_TOOLS_LABELS,
  askAnAgentNoToolsOffered,
  readAskAnAgentPromptFromFile,
  clearAskAnAgentTools,
  keepInMoreInputs,
  readAskAnAgentSetup,
  setAskAnAgentModel,
  setAskAnAgentResponse,
  setAskAnAgentTools,
  sameWorkflowStepInputs,
  setWorkflowStepInput,
  writeAskAnAgentFields,
  writeAskAnAgentPromptHere,
  ASK_AN_AGENT_REFUSALS,
  ASK_AN_AGENT_MAX_FIELDS,
  ASK_AN_AGENT_TOOLS,
  askAnAgentFastModeDescription,
  askAnAgentFastModeSettable,
  askAnAgentCollidingInputs,
  askAnAgentExposesInherited,
  askAnAgentInputCollisions,
  askAnAgentPromptCollides,
  askAnAgentPromptFileResolvesBlank,
  askAnAgentSchemaCheckedAtRun,
  askAnAgentOptionalFieldsSettable,
  askAnAgentMaxTurnsSettable,
  askAnAgentToolsDescription,
  type AskAnAgentChoice,
  type AskAnAgentEdit,
  type AskAnAgentField,
  type AskAnAgentFieldType,
  type AskAnAgentHarness,
  type AskAnAgentResponse,
  type AskAnAgentSetupModel,
  type AskAnAgentTools,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from './ask-an-agent-setup';
import {
  parkPendingWorkflowField,
  parkedPendingWorkflowFieldKeys,
  unparkPendingWorkflowField,
  usePendingWorkflowField,
} from './WorkflowStepSettings';
import type { RequestInputRow } from './request-input-setup';
import type { TriggerInputRowsDraft } from './trigger-input-setup';

export interface AskAnAgentSetupProps {
  /** The step's `with` inputs. */
  readonly inputs: WorkflowStepInputs;
  /** Applies the step's new inputs. */
  readonly onInputsChange: (
    next: Record<string, WorkflowStepInputValue>,
  ) => void;
  /** The harness a model runs on, as the host resolves it. */
  readonly harnessOf: (
    model: WorkflowStepInputValue | undefined,
  ) => AskAnAgentHarness;
  /**
   * The host's model picker, showing `model` (undefined for the default) and
   * calling `select` with the model chosen.
   */
  readonly renderModelPicker: (props: {
    readonly model: string | undefined;
    readonly select: (model: string | undefined) => void;
    readonly disabled: boolean;
  }) => ReactNode;
  /** The thinking levels the step's model supports. */
  readonly thinkingLevels: readonly ThinkingLevel[];
  /**
   * The workflow's own model aliases, offered beside the picker so a step
   * can name one, or keep the one it names.
   */
  readonly modelAliases?: readonly string[];
  /**
   * Whether the picker knows `model`. A model it doesn't know is shown and
   * edited as a model ID, as written.
   */
  readonly isKnownModel?: (model: string) => boolean;
  /** The host's editor for every input the layout doesn't edit. */
  readonly moreInputs: ReactNode;
  /** How many inputs More inputs holds. */
  readonly moreInputsCount: number;
  /**
   * The layout's inputs More inputs held when the panel opened. They stay
   * there, shown here as kept, while they're edited.
   */
  readonly keptInMoreInputs?: ReadonlySet<string>;
  /** More inputs holds a draft a save waits for: it stays open. */
  readonly moreInputsPending?: boolean;
  /**
   * The step these inputs belong to, as an object the host replaces on any
   * edit: drafts typed but not yet used are kept for it across a card
   * switch, and dropped once the step changes (an edit, a move, undo).
   */
  readonly draftKey?: object;
  /** The step's action and its other step fields, as the host edits them. */
  readonly action?: ReactNode;
  readonly readonly?: boolean;
  /**
   * `INPUT_*` names the step inherits from its workflow's, job's or own
   * environment: one Setup sets locks it, since the runner may read it.
   */
  readonly inheritedInputs?: readonly string[];
}

/** A Start chat place picked but not yet written (it waits for its task or chat). */
export interface StartChatPlaceDraft {
  readonly target?: { readonly kind: 'project' | 'bot'; readonly id: string };
  readonly taskId?: string;
  /** The task waits for a chat (Existing chat), not only for itself. */
  readonly waitsForChat?: true;
}

/** What Setup holds for a step that its inputs don't (yet). */
export interface SetupDrafts {
  inline?: string;
  file?: string;
  schema?: string;
  rows?: readonly AskAnAgentField[];
  responseError?: string;
  /** A Tools preset typed in More inputs, not yet one the action takes. */
  presetDraft?: string;
  /** A model ID typed, not yet written (or refused). */
  modelId?: string;
  /** A prompt file path typed over the stored one, not yet written. */
  fileText?: string;
  modelError?: string;
  moreError?: string;
  /** Start chat: a message file typed for "Read it from a file", not yet used. */
  messageFile?: string;
  /** Start chat: a place waiting for its task, or a task for its chat. */
  placeDraft?: StartChatPlaceDraft;
  /** Start chat: Existing chat chosen, before a chat is picked. */
  choosingChat?: true;
  /** Action Setup: text typed into a field that its action would refuse. */
  formDrafts?: Readonly<Record<string, string>>;
  /** Action Setup: rows that can't be written yet (a blank or repeated name). */
  recordDrafts?: Readonly<
    Record<string, readonly (readonly [string, string])[]>
  >;
  /** Ask for input: rows that can't be written yet (a blank key). */
  inputRowDrafts?: Readonly<Record<string, readonly RequestInputRow[]>>;
  /**
   * Split: path names the split refused, by path job ID, with the name the
   * path had when typed over (`base`) and why.
   */
  pathNames?: Readonly<Record<string, SplitPathNameDraft>>;
  /** Trigger Asks for: rows that can't be written yet, by entry or `all`. */
  triggerInputRows?: Readonly<Record<string, TriggerInputRowsDraft>>;
}

/** A path name the split refused, kept until it's fixed or dropped. */
export interface SplitPathNameDraft {
  readonly text: string;
  readonly base: string;
  readonly reason: string;
}

type SetupDraft<K extends keyof SetupDrafts> = NonNullable<SetupDrafts[K]>;

/**
 * Drafts typed but not yet used (a prompt, a prompt file, a schema, rows a
 * rename was refused for), kept per step object, so a card switch and back
 * shows them again. They always sit on the step as it is now: an edit made
 * while Setup is open moves them to the step it makes. Nothing is written
 * when a draft is left, and a step returned by undo, or never shown with
 * the draft, has none.
 */
const setupDrafts = new WeakMap<object, SetupDrafts>();

/**
 * Where a step's drafts went when an edit replaced it, until Setup shows
 * the new step: Setup closing first (Escape) parks them under that one.
 */
const movedDrafts = new WeakMap<object, object>();

function latestDraftKey(draftKey: object): object {
  let key = draftKey;
  for (let next = movedDrafts.get(key); next !== undefined; ) {
    key = next;
    next = movedDrafts.get(key);
  }
  return key;
}

/**
 * Whether `step` is the step `origin` became through Setup's own edits: work
 * started for `origin` (a chat being checked) still belongs to `step`. Any
 * other edit, undo, or another card is a different step.
 */
export function isLatestSetupStep(origin: object, step: object): boolean {
  return latestDraftKey(origin) === step;
}

/**
 * Moves a step's Setup drafts, and the pending save they hold, to the step
 * an edit replaces it with, as the host builds that step: they're kept
 * even if Setup closes before it shows the new one.
 */
export function moveSetupDrafts(from: object, to: object): void {
  if (from === to) return;
  const drafts = setupDrafts.get(from);
  if (drafts !== undefined) {
    setupDrafts.set(to, drafts);
    setupDrafts.delete(from);
  }
  movedDrafts.set(from, to);
  // A save parked for the old step (its card isn't shown) waits for the
  // new one instead, which still holds the drafts.
  if (parkedPendingWorkflowFieldKeys().includes(from)) {
    unparkPendingWorkflowField(from);
    parkPendingWorkflowField(to);
  }
}

function rememberDraft<K extends keyof SetupDrafts>(
  key: object,
  slot: K,
  value: SetupDraft<K> | null,
): void {
  // A draft set after an edit replaced its step belongs with the new one.
  const draftKey = latestDraftKey(key);
  const next: SetupDrafts = { ...setupDrafts.get(draftKey) };
  if (value === null) delete next[slot];
  else next[slot] = value;
  setupDrafts.set(draftKey, next);
}

/**
 * Drops a removed split path's refused name from its router step's drafts
 * (the split's new router step, once a removal applied), and the save it
 * held when no other path's name is still refused.
 */
export function dropSplitPathDraft(
  routerStep: object,
  pathJobId: string,
): void {
  const key = latestDraftKey(routerStep);
  const drafts = setupDrafts.get(key);
  const names = drafts?.pathNames;
  if (drafts === undefined || names === undefined) return;
  const rest = Object.fromEntries(
    Object.entries(names).filter(([jobId]) => jobId !== pathJobId),
  );
  const next: SetupDrafts = { ...drafts };
  if (Object.keys(rest).length > 0) next.pathNames = rest;
  else delete next.pathNames;
  setupDrafts.set(key, next);
  if (next.pathNames === undefined) unparkPendingWorkflowField(key);
}

/**
 * Keeps only what `keep` returns of a step's `slot` draft, from outside
 * Setup: an edit made while its card is closed (undo) can leave part of a
 * draft over fields that are gone. A step left with no draft no longer
 * holds a save.
 */
export function pruneSetupDraft<K extends keyof SetupDrafts>(
  draftKey: object,
  slot: K,
  keep: (draft: SetupDraft<K>) => SetupDraft<K> | null,
): void {
  const key = latestDraftKey(draftKey);
  const drafts = setupDrafts.get(key);
  const current = drafts?.[slot];
  if (drafts === undefined || current === undefined) return;
  const kept = keep(current);
  if (kept === current) return;
  const next: SetupDrafts = { ...drafts };
  if (kept === null) delete next[slot];
  else next[slot] = kept;
  if (Object.values(next).every((draft) => draft === undefined))
    discardSetupDrafts(key);
  else setupDrafts.set(key, next);
}

/**
 * Drops a step's Setup drafts, and the pending save they hold, once Setup
 * no longer edits its inputs (its action changed): nothing could show them.
 */
export function discardSetupDrafts(draftKey: object): void {
  setupDrafts.delete(draftKey);
  unparkPendingWorkflowField(draftKey);
}

/**
 * A draft still pending when Setup closes (another card is chosen) keeps a
 * save and leaving the editor waiting, for this step, until it shows here
 * again or the host releases it: `pending` says which drafts count.
 */
export function useParkedSetupDrafts(
  draftKey: object | undefined,
  pending: (drafts: Readonly<SetupDrafts>) => boolean,
): void {
  const leaving = useRef({ draftKey, pending });
  leaving.current = { draftKey, pending };
  useEffect((): (() => void) | undefined => {
    if (draftKey === undefined) return undefined;
    unparkPendingWorkflowField(draftKey);
    return (): void => {
      const latest = leaving.current;
      if (latest.draftKey === undefined) return;
      // An edit made as Setup closed moved the drafts to its new step.
      const key = latestDraftKey(latest.draftKey);
      const drafts = setupDrafts.get(key);
      if (drafts !== undefined && latest.pending(drafts))
        parkPendingWorkflowField(key);
    };
  }, [draftKey]);
}

/** Response fields compared by content, whatever order they were added. */
function fieldsByName(fields: readonly AskAnAgentField[]): string {
  return JSON.stringify(
    [...fields].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    ),
  );
}

/** Whether a step's drafts hold text its inputs don't, as the fields show. */
function setupDraftsPending(
  drafts: SetupDrafts,
  setup: AskAnAgentSetupModel,
): boolean {
  const response = setup.response;
  if (drafts.presetDraft !== undefined) return true;
  if (
    setup.promptSource === 'file' &&
    drafts.fileText !== undefined &&
    drafts.fileText.trim() !== '' &&
    drafts.fileText !== setup.promptFile
  )
    return true;
  if (
    drafts.modelId !== undefined &&
    drafts.modelId.trim() !== '' &&
    drafts.modelId !== (setup.model.kind === 'value' ? setup.model.value : '')
  )
    return true;
  // A prompt draft shows only beside the source it replaces.
  if (
    setup.promptSource === 'file' &&
    drafts.inline !== undefined &&
    drafts.inline.trim() !== ''
  )
    return true;
  if (
    setup.promptSource === 'inline' &&
    drafts.file !== undefined &&
    drafts.file.trim() !== ''
  )
    return true;
  const storedSchema =
    response.kind === 'schema'
      ? response.text
      : response.kind === 'fields'
        ? writeAskAnAgentFields(response.fields)
        : '';
  if (drafts.schema !== undefined) return drafts.schema !== storedSchema;
  if (response.kind === 'schema' || drafts.rows === undefined) return false;
  const stored = response.kind === 'fields' ? response.fields : [];
  return (
    drafts.rows.length > 0 && fieldsByName(drafts.rows) !== fieldsByName(stored)
  );
}

/** The stored schema text for a response: none is the empty string. */
function storedSchemaText(response: AskAnAgentResponse): string {
  return response.kind === 'schema'
    ? response.text
    : response.kind === 'fields'
      ? writeAskAnAgentFields(response.fields)
      : '';
}

/**
 * A Setup draft for a step, kept across a card switch and moved with each
 * edit, as Setup's own fields keep theirs. Hosts use it for drafts they
 * render beside the layout (More inputs).
 */
export const useSetupDraft = useStoredDraft;

function useStoredDraft<K extends keyof SetupDrafts>(
  draftKey: object | undefined,
  slot: K,
  initial: SetupDraft<K> | null = null,
): [SetupDraft<K> | null, (next: SetupDraft<K> | null) => void] {
  const [value, setValue] = useState<SetupDraft<K> | null>(() => {
    if (draftKey === undefined) return initial;
    // Setup shows this step now (undo may have brought it back): drafts set
    // from here on are its own.
    movedDrafts.delete(draftKey);
    return setupDrafts.get(draftKey)?.[slot] ?? initial;
  });
  const previous = useRef(draftKey);
  useEffect(() => {
    const from = previous.current;
    previous.current = draftKey;
    if (from !== undefined && from !== draftKey)
      rememberDraft(from, slot, null);
    if (draftKey !== undefined) rememberDraft(draftKey, slot, value);
  }, [draftKey, slot, value]);
  // Kept as it's set, too: Setup can close (Escape, another card) before
  // the effect above runs.
  const set = (next: SetupDraft<K> | null): void => {
    setValue(next);
    if (draftKey !== undefined) rememberDraft(draftKey, slot, next);
  };
  return [value, set];
}

/** Alias choices are `alias:<index>` in the aliases listed. */
const MODEL_ALIAS_PREFIX = 'alias:';

/** The alias choice that means a model from the picker instead. */
const MODEL_FROM_PICKER = '__model__';
/** The model choice that means a model ID typed as it is. */
const MODEL_BY_ID = '__model_id__';

/**
 * A text draft that starts from `value` and starts again whenever `value`
 * changes elsewhere (an edit applied, a source switched), so the box always
 * shows what's stored unless the person is typing something it can't keep.
 */
function useSeededDraft(value: string): [string, (next: string) => void] {
  const [draft, setDraft] = useState(value);
  const seeded = useRef(value);
  if (seeded.current !== value) {
    seeded.current = value;
    setDraft(value);
  }
  return [draft, setDraft];
}

const FIELD_TYPES: readonly {
  readonly value: AskAnAgentFieldType;
  readonly label: string;
}[] = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'integer', label: 'Whole number' },
  { value: 'boolean', label: 'Yes or no' },
];

const FAST_MODE_OPTIONS: readonly SegmentedControlOption<
  'default' | 'on' | 'off'
>[] = [
  { value: 'default', label: 'Default' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

/** What a control shows for a value it can't: kept, and edited elsewhere. */
function keptValue(text: string, expression: string): ReactNode {
  return text.includes('${{') ? (
    expression
  ) : (
    <>
      {/* Authored: never recorded. */}
      Set to “<span className={REPLAY_BLOCK_CLASS}>{text}</span>”, which only
      More inputs can change.
    </>
  );
}

/**
 * Setup for an Ask an agent step (`builtin/agent-prompt`, CAN-7836 phase
 * 03): the prompt with its model and thinking, Tools, Response as Text or
 * Fields, and disclosures for Instructions, Plugins, Limits and session and
 * More inputs. Each control writes only its own inputs; a value no control
 * can show stays as written, in More inputs.
 */
export function AskAnAgentSetup({
  inputs,
  onInputsChange,
  harnessOf,
  renderModelPicker,
  thinkingLevels,
  modelAliases = [],
  isKnownModel = (): boolean => true,
  moreInputs,
  moreInputsCount,
  keptInMoreInputs,
  moreInputsPending = false,
  draftKey,
  action,
  readonly: hostReadonly = false,
  inheritedInputs,
}: AskAnAgentSetupProps): JSX.Element {
  const setup = keepInMoreInputs(
    readAskAnAgentSetup(inputs),
    inputs,
    keptInMoreInputs ?? new Set<string>(),
  );
  // Another input the runner reads under a name Setup sets may be the one
  // it uses: Setup shows the step, not changeable, until it's resolved.
  const colliding = askAnAgentCollidingInputs(
    inputs,
    inheritedInputs,
    harnessOf(inputs.model),
  );
  const readonly = hostReadonly || colliding.length > 0;
  const collisionId = useId();
  const harness = harnessOf(inputs.model);
  // A draft still pending when Setup closes (another card is chosen) keeps
  // a save and leaving the editor waiting, for this step, until it shows
  // here again or the host releases it.
  const leaving = useRef({ inputs, draftKey });
  leaving.current = { inputs, draftKey };
  useEffect((): (() => void) | undefined => {
    if (draftKey === undefined) return undefined;
    unparkPendingWorkflowField(draftKey);
    return (): void => {
      const latest = leaving.current;
      if (latest.draftKey === undefined) return;
      // An edit made as Setup closed moved the drafts to its new step.
      const key = latestDraftKey(latest.draftKey);
      const drafts = setupDrafts.get(key);
      if (
        drafts !== undefined &&
        setupDraftsPending(drafts, readAskAnAgentSetup(latest.inputs))
      )
        parkPendingWorkflowField(key);
    };
  }, [draftKey]);
  // A refused model keeps its reason, and a model ID typed keeps its text,
  // across a card switch, as Setup's other drafts do.
  const [modelError, setModelError] = useStoredDraft(draftKey, 'modelError');
  const [modelIdDraft, setModelIdDraft] = useStoredDraft(draftKey, 'modelId');
  const [moreOpen, setMoreOpen] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  // A refused response edit keeps its reason across a card switch, as its
  // rows do.
  const [responseError, setResponseError] = useStoredDraft(
    draftKey,
    'responseError',
  );

  // A refused edit of a field with no error of its own (a limit, the
  // instructions) says why here.
  const [editError, setEditError] = useState<string | null>(null);
  const editErrorId = useId();
  // An edit that changes nothing writes nothing, so the draft stays clean.
  // One that removes an input the step sets, letting the runner read one it
  // inherits under that name, is refused.
  const commit = (next: Record<string, WorkflowStepInputValue>): boolean => {
    if (askAnAgentExposesInherited(inputs, next, inheritedInputs, harnessOf))
      return false;
    if (!sameWorkflowStepInputs(next, inputs)) onInputsChange(next);
    return true;
  };
  const set = (key: string, value: WorkflowStepInputValue | undefined): void =>
    setEditError(
      commit(setWorkflowStepInput(inputs, key, value))
        ? null
        : ASK_AN_AGENT_REFUSALS.inheritedInput,
    );
  const apply = (
    edit: AskAnAgentEdit,
    setError: (error: string | null) => void,
  ): boolean => {
    if (!edit.ok) {
      setError(edit.reason);
      return false;
    }
    if (!commit(edit.inputs)) {
      setError(ASK_AN_AGENT_REFUSALS.inheritedInput);
      return false;
    }
    setError(null);
    return true;
  };

  // A Codex model can't run a step with no tools: it says so until either
  // changes.
  const noToolsConflict =
    setup.tools.kind === 'value' &&
    setup.tools.value === 'none' &&
    harness === 'codex';
  const schemaSet = setup.response.kind !== 'text';
  const selectModel = (model: string | undefined): boolean =>
    apply(
      setAskAnAgentModel(
        inputs,
        model,
        harnessOf(model),
        harnessOf(inputs.model),
      ),
      setModelError,
    );
  // A model the workflow names by alias (its own, or a built-in `$` one)
  // shows as that alias; the picker lists only models.
  const named = setup.model.kind === 'value' ? setup.model.value : null;
  // Matched trimmed, as the resolver reads it; kept as written.
  const alias =
    named !== null &&
    (modelAliases.includes(named.trim()) || named.trim().startsWith('$'))
      ? named
      : null;
  const aliases =
    alias !== null && !modelAliases.includes(alias)
      ? [...modelAliases, alias]
      : modelAliases;
  // How the step names its model: an alias, a model from the picker, or a
  // model ID typed as it is (one the picker doesn't list stays that way).
  const [modelSource, setModelSource] = useState<'picker' | 'id' | null>(null);
  // A model changed from outside (or written here) drops the ID typed for
  // the one before.
  const [syncedModel, setSyncedModel] = useState(named);
  if (syncedModel !== named) {
    setSyncedModel(named);
    setModelIdDraft(null);
  }
  // The person's choice wins; until they make one, the stored model says.
  // A model ID still being typed shows where it was typed.
  const source: 'alias' | 'picker' | 'id' =
    modelSource ??
    (modelIdDraft !== null
      ? 'id'
      : alias !== null
        ? 'alias'
        : named !== null && !isKnownModel(named)
          ? 'id'
          : 'picker');

  return (
    <Stack gap="section" data-testid="ask-an-agent-setup">
      {editError !== null ? (
        <FieldError
          id={editErrorId}
          data-testid="ask-an-agent-setup-edit-error"
        >
          {editError}
        </FieldError>
      ) : null}
      {colliding.length > 0 ? (
        <FieldError id={collisionId} data-testid="ask-an-agent-setup-collision">
          {/* Input names are authored: never recorded. */}
          The agent also gets{' '}
          <span className={REPLAY_BLOCK_CLASS}>{colliding.join(', ')}</span>,
          under a name Setup sets, and may use it instead. Rename or remove it
          in More inputs, or in the workflow’s environment, to edit Setup.
        </FieldError>
      ) : null}
      <PromptField
        collides={askAnAgentPromptCollides(inputs)}
        draftKey={draftKey}
        promptSource={setup.promptSource}
        prompt={setup.prompt}
        promptFile={setup.promptFile}
        promptFileExpression={setup.promptFileExpression}
        disabled={readonly}
        onPromptChange={(value): void => set('prompt', value)}
        onPromptFileChange={(value): void => {
          // A file that always resolves blank reads the prompt here, which
          // the step may not have: it's refused until there's one.
          if (
            askAnAgentPromptFileResolvesBlank(value) &&
            setup.prompt.trim() === ''
          ) {
            setModelError(ASK_AN_AGENT_REFUSALS.promptFileBlank);
            return;
          }
          setModelError(null);
          set('prompt_file', value);
        }}
        onWriteHere={(text): boolean =>
          apply(writeAskAnAgentPromptHere(inputs, text), setModelError)
        }
        onReadFromFile={(file): boolean => {
          // Reading the file clears the prompt here, so a file that always
          // resolves blank would leave the step none.
          if (askAnAgentPromptFileResolvesBlank(file)) {
            setModelError(ASK_AN_AGENT_REFUSALS.promptFileBlank);
            return false;
          }
          if (!commit(readAskAnAgentPromptFromFile(inputs, file))) {
            setModelError(ASK_AN_AGENT_REFUSALS.inheritedInput);
            return false;
          }
          setModelError(null);
          return true;
        }}
        onDismissError={(): void => setModelError(null)}
        toolbar={
          <div
            className="flex flex-wrap items-center gap-2"
            data-testid="ask-an-agent-setup-model"
          >
            {setup.model.kind === 'other' ? (
              <KeptValue
                label={
                  setup.model.text.includes('${{')
                    ? 'Model from inputs'
                    : 'Model in More inputs'
                }
                // The expression is authored: never recorded.
                detail={setup.model.text}
                testId="ask-an-agent-setup-model-kept"
              />
            ) : (
              <>
                <Select
                  aria-label="How the model is named"
                  // Alias IDs are authored: replay blocks the labels, and
                  // each option's value is its place, not its ID.
                  blockLabelsInReplay
                  value={
                    source === 'alias' && alias !== null
                      ? `${MODEL_ALIAS_PREFIX}${String(aliases.indexOf(alias))}`
                      : source === 'id'
                        ? MODEL_BY_ID
                        : MODEL_FROM_PICKER
                  }
                  disabled={readonly}
                  data-testid="ask-an-agent-setup-model-source"
                  options={[
                    { value: MODEL_FROM_PICKER, label: 'A model' },
                    { value: MODEL_BY_ID, label: 'A model ID' },
                    ...aliases.map((id, index) => ({
                      value: `${MODEL_ALIAS_PREFIX}${String(index)}`,
                      label: id,
                    })),
                  ]}
                  onValueChange={(value): void => {
                    if (value === MODEL_BY_ID) {
                      // Nothing changes until an ID is typed.
                      setModelSource('id');
                      return;
                    }
                    // Leaving the ID box drops the ID typed there, and its
                    // reason: nothing else shows them.
                    setModelIdDraft(null);
                    setModelError(null);
                    if (value === MODEL_FROM_PICKER) {
                      // The step keeps its model until one is picked.
                      setModelSource('picker');
                      return;
                    }
                    const chosen =
                      aliases[Number(value.slice(MODEL_ALIAS_PREFIX.length))];
                    if (chosen === undefined) return;
                    setModelSource(null);
                    selectModel(chosen);
                  }}
                />
                {source === 'picker'
                  ? renderModelPicker({
                      // Only a catalog model shows here: an alias or another
                      // ID the step names is authored text, kept until a
                      // model is picked.
                      model:
                        alias === null && named !== null && isKnownModel(named)
                          ? named
                          : undefined,
                      disabled: readonly,
                      // A model the picker offers that no catalog here
                      // confirms (a gateway model) shows in the ID box,
                      // so the control shows what the step stores.
                      select: (model): void => {
                        if (
                          selectModel(model) &&
                          model !== undefined &&
                          model !== '' &&
                          !isKnownModel(model)
                        )
                          setModelSource('id');
                      },
                    })
                  : null}
                {source === 'picker' &&
                named !== null &&
                (alias !== null || !isKnownModel(named)) ? (
                  <span className="text-xs text-pretty fg-tertiary">
                    The step keeps the model it names until you pick one.
                  </span>
                ) : null}
                {source === 'id' ? (
                  <ModelIdField
                    model={named ?? ''}
                    draft={modelIdDraft}
                    onDraftChange={setModelIdDraft}
                    disabled={readonly}
                    onChange={selectModel}
                  />
                ) : null}
              </>
            )}
            {setup.thinking.kind === 'other' ? (
              <KeptValue
                label={
                  setup.thinking.text.includes('${{')
                    ? 'Thinking from inputs'
                    : 'Thinking in More inputs'
                }
                detail={setup.thinking.text}
                testId="ask-an-agent-setup-thinking-kept"
              />
            ) : (
              <ThinkingLevelControl
                variant="capsule"
                includeLow
                allowWorkspaceDefault
                disabled={readonly}
                testId="ask-an-agent-setup-thinking"
                value={
                  setup.thinking.kind === 'value'
                    ? setup.thinking.value
                    : undefined
                }
                supportedLevels={
                  // A level set already stays offered, so it shows as set.
                  setup.thinking.kind === 'value' &&
                  !thinkingLevels.includes(setup.thinking.value)
                    ? [...thinkingLevels, setup.thinking.value]
                    : thinkingLevels
                }
                onChange={(level): void => set('thinking_effort', level)}
              />
            )}
          </div>
        }
        error={modelError}
      />

      <ToolsField
        collides={
          askAnAgentInputCollisions(inputs, 'permission_preset').length > 0
        }
        tools={setup.tools}
        harness={harness}
        schemaSet={schemaSet}
        disabled={readonly}
        error={
          toolsError ??
          (noToolsConflict ? ASK_AN_AGENT_REFUSALS.noToolsHarness : null)
        }
        onChange={(tools): void => {
          apply(
            tools === null
              ? clearAskAnAgentTools(inputs)
              : // Resolved again now: the catalog may have moved the
                // model to another harness since this rendered.
                setAskAnAgentTools(inputs, tools, harnessOf(inputs.model)),
            setToolsError,
          );
        }}
      />

      <ResponseField
        draftKey={draftKey}
        response={setup.response}
        plan={setup.tools.kind === 'value' && setup.tools.value === 'plan'}
        disabled={readonly}
        error={responseError}
        requiredOnly={!askAnAgentOptionalFieldsSettable(harness)}
        onDismissError={(): void => setResponseError(null)}
        onChange={(response): string | null => {
          const edit = setAskAnAgentResponse(
            inputs,
            response,
            harnessOf(inputs.model),
          );
          if (!apply(edit, setResponseError) || !edit.ok) return null;
          return storedSchemaText(readAskAnAgentSetup(edit.inputs).response);
        }}
      />

      <Divider />
      <div className="flex flex-col gap-1">
        <Disclosure
          label="Instructions"
          hint={setup.instructions === '' ? 'None' : 'Set'}
          dataTestId="ask-an-agent-setup-instructions"
        >
          <FormField
            label="Instructions"
            description="Added to the agent’s system prompt for this step."
          >
            {(control) => (
              <TextArea
                {...control}
                rows={4}
                value={setup.instructions}
                placeholder="None"
                disabled={readonly}
                data-testid="ask-an-agent-setup-instructions-text"
                onChange={(event): void =>
                  set('system_prompt', event.target.value || undefined)
                }
              />
            )}
          </FormField>
        </Disclosure>
        <Disclosure
          label="Plugins"
          hint={setup.pluginCollection === '' ? 'None' : 'Set'}
          dataTestId="ask-an-agent-setup-plugins"
        >
          <FormField
            label="Plugin collection"
            description="The collection of plugins the agent loads, by ID."
          >
            {(control) => (
              <TextInput
                {...control}
                mono
                value={setup.pluginCollection}
                placeholder="None"
                disabled={readonly}
                data-testid="ask-an-agent-setup-plugin-collection"
                onChange={(event): void =>
                  set('plugin_collection_id', event.target.value || undefined)
                }
              />
            )}
          </FormField>
        </Disclosure>
        <Disclosure
          label="Limits and session"
          hint={
            setup.maxTurns.kind === 'unset' &&
            setup.persistSession.kind === 'unset' &&
            setup.settingSources === '' &&
            setup.fastMode.kind === 'unset'
              ? 'Defaults'
              : 'Set'
          }
          dataTestId="ask-an-agent-setup-limits"
        >
          <LimitsFields
            setup={setup}
            harness={harness}
            disabled={readonly}
            onChange={set}
          />
        </Disclosure>
        <Disclosure
          // A draft held here stays in view: a save that waits for it shows it.
          open={moreOpen || moreInputsPending}
          onOpenChange={setMoreOpen}
          keepMounted
          label="More inputs"
          hint={
            moreInputsCount === 0
              ? 'None set'
              : `${String(moreInputsCount)} set`
          }
          dataTestId="ask-an-agent-setup-more"
        >
          {moreInputs}
        </Disclosure>
        {action !== undefined ? (
          <Disclosure label="Action" dataTestId="ask-an-agent-setup-action">
            {action}
          </Disclosure>
        ) : null}
      </div>
    </Stack>
  );
}

/** Why a Tools option can't be chosen for this step, or null. */
function toolsUnavailable(
  value: AskAnAgentTools,
  harness: AskAnAgentHarness,
  schemaSet: boolean,
): string | null {
  if (value === 'none' && !askAnAgentNoToolsOffered(harness))
    return harness === 'unknown'
      ? 'Offered once the step’s model is one known to run on Claude.'
      : 'Runs only on Claude models.';
  if (value === 'plan' && schemaSet) return 'A Plan step can’t return fields.';
  return null;
}

function ToolsField({
  collides,
  tools,
  harness,
  schemaSet,
  disabled: hostDisabled,
  error,
  onChange,
}: {
  /** Another input reaches the runner as Tools too. */
  readonly collides: boolean;
  readonly tools: AskAnAgentChoice<AskAnAgentTools>;
  readonly harness: AskAnAgentHarness;
  readonly schemaSet: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  /** Null for Default: no preset, so each harness uses its own. */
  readonly onChange: (tools: AskAnAgentTools | null) => void;
}): JSX.Element {
  // Each panel's choice is its own radio group.
  const group = `ask-an-agent-tools-${useId()}`;
  const errorId = useId();
  // The runner may read the other input, so what's checked here may not be
  // what runs: the choice is shown, not changeable, until it's resolved.
  const shownError =
    error ?? (collides ? ASK_AN_AGENT_REFUSALS.toolsCollision : null);
  const disabled = hostDisabled || collides;
  return (
    <Stack gap="inline" data-testid="ask-an-agent-setup-tools">
      <Heading level={3} variant="label">
        Tools
      </Heading>
      {tools.kind === 'other' ? (
        <span className="text-xs text-pretty fg-tertiary">
          {keptValue(
            tools.text,
            'Set by an expression, which only More inputs can change.',
          )}
        </span>
      ) : null}
      <div
        role="radiogroup"
        aria-label="Tools"
        {...(shownError === null ? {} : { 'aria-describedby': errorId })}
        className="flex flex-col gap-1"
      >
        <ChoiceField
          kind="radio"
          name={group}
          label="Default"
          description={askAnAgentToolsDescription(null, harness)}
          checked={tools.kind === 'unset'}
          disabled={disabled || tools.kind === 'other'}
          data-testid="ask-an-agent-setup-tools-default"
          onChange={(): void => onChange(null)}
        />
        {ASK_AN_AGENT_TOOLS.map((value) => {
          const unavailable = toolsUnavailable(value, harness, schemaSet);
          const checked = tools.kind === 'value' && tools.value === value;
          return (
            <ChoiceField
              key={value}
              kind="radio"
              name={group}
              label={ASK_AN_AGENT_TOOLS_LABELS[value]}
              description={
                unavailable ?? askAnAgentToolsDescription(value, harness)
              }
              checked={checked}
              // A choice the step already has stays shown as chosen.
              disabled={
                disabled ||
                tools.kind === 'other' ||
                (unavailable !== null && !checked)
              }
              data-testid={`ask-an-agent-setup-tools-${value}`}
              onChange={(): void => onChange(value)}
            />
          );
        })}
      </div>
      {shownError === null ? null : (
        <FieldError id={errorId} data-testid="ask-an-agent-setup-tools-error">
          <span className={REPLAY_BLOCK_CLASS}>{shownError}</span>
        </FieldError>
      )}
    </Stack>
  );
}

/**
 * A model ID typed as it is, written when the person leaves the field or
 * presses Enter: a partial ID (a lone `$`) is never stored. A blank one
 * keeps the model the step has.
 */
function ModelIdField({
  model,
  draft: typed,
  onDraftChange,
  disabled,
  onChange,
}: {
  readonly model: string;
  /** The ID typed, not yet written; null shows the stored model. */
  readonly draft: string | null;
  readonly onDraftChange: (draft: string | null) => void;
  readonly disabled: boolean;
  /** Writes the model; false when it's refused. */
  readonly onChange: (model: string) => boolean;
}): JSX.Element {
  const draft = typed ?? model;
  const setDraft = (next: string): void =>
    onDraftChange(next === model ? null : next);
  // Changed only when the text differs from what's stored, exactly: an ID
  // stored with spaces stays as it is until the person edits it.
  const edited = draft !== model;
  const dirty = edited && draft.trim() !== '';
  // A save while it's typed in waits for it, as other commit-on-blur
  // fields do (CAN-7836).
  usePendingWorkflowField(dirty);
  const commitId = (): void => {
    if (!edited) return;
    const id = draft.trim();
    if (id === '' || id === model) {
      onDraftChange(null);
      return;
    }
    if (onChange(id)) onDraftChange(null);
  };
  return (
    <TextInput
      aria-label="Model ID"
      mono
      className="min-w-0 flex-1"
      value={draft}
      placeholder="model-id"
      disabled={disabled}
      data-testid="ask-an-agent-setup-model-id"
      data-commit-on-blur={dirty ? 'dirty' : ''}
      onChange={(event): void => setDraft(event.target.value)}
      onBlur={commitId}
      onKeyDown={(event): void => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        commitId();
      }}
    />
  );
}

/** A value kept as written, which the layout shows but doesn't change. */
function KeptValue({
  label,
  detail,
  testId,
}: {
  readonly label: string;
  readonly detail: string;
  readonly testId: string;
}): JSX.Element {
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5 text-xs"
      data-testid={testId}
    >
      <Badge tone="neutral">{label}</Badge>
      {/* Authored: never recorded. */}
      <span
        className={`min-w-0 truncate font-mono fg-tertiary ${REPLAY_BLOCK_CLASS}`}
      >
        {detail}
      </span>
    </span>
  );
}

function PromptField({
  collides,
  promptSource,
  prompt,
  promptFile,
  promptFileExpression,
  disabled: hostDisabled,
  toolbar,
  error,
  onPromptChange,
  onPromptFileChange,
  onWriteHere,
  onReadFromFile,
  onDismissError,
  draftKey,
}: {
  /** Another input reaches the runner as the prompt or its file. */
  readonly collides: boolean;
  readonly promptSource: 'inline' | 'file';
  readonly prompt: string;
  readonly promptFile: string;
  /** The file is an expression; the inline prompt is its fallback. */
  readonly promptFileExpression: boolean;
  readonly disabled: boolean;
  readonly toolbar: ReactNode;
  readonly error: string | null;
  readonly onPromptChange: (value: string) => void;
  readonly onPromptFileChange: (value: string) => void;
  /**
   * Switches to the inline prompt, written as `text` (or the inline prompt
   * the step has). False when there's no prompt to switch to yet.
   */
  readonly onWriteHere: (text?: string) => boolean;
  /** Reads the prompt from `file`; false when that's refused. */
  readonly onReadFromFile: (file: string) => boolean;
  /** Clears a refusal shown for a draft that's been dismissed. */
  readonly onDismissError: () => void;
  readonly draftKey: object | undefined;
}): JSX.Element {
  // "Read it from a file" asks for the file first: nothing changes until
  // there is one to read.
  const [fileDraft, setFileDraft] = useStoredDraft(draftKey, 'file');
  // The file being read, as typed: written when the box is left, kept for
  // the step across a card switch while it isn't (a refused path, with its
  // reason), and started again from the stored file whenever that changes.
  const [fileTextDraft, setFileTextDraft] = useStoredDraft(
    draftKey,
    'fileText',
  );
  const [syncedFile, setSyncedFile] = useState(promptFile);
  if (syncedFile !== promptFile) {
    setSyncedFile(promptFile);
    setFileTextDraft(null);
  }
  const fileText = fileTextDraft ?? promptFile;
  const setFileText = (text: string): void =>
    setFileTextDraft(text === promptFile ? null : text);
  // "Write it here instead" on a step with no inline prompt opens one to
  // write: the file stays until the prompt has text.
  const [inlineDraft, setInlineDraft] = useStoredDraft(draftKey, 'inline');
  // A source changed from outside (More inputs, the assistant) leaves no
  // place to show the other source's draft: it's dropped, with the reason
  // it was opened, rather than held where it can't be used.
  if (promptSource === 'inline' && inlineDraft !== null) setInlineDraft(null);
  if (promptSource === 'file' && fileDraft !== null) setFileDraft(null);
  if (promptSource === 'inline' && fileTextDraft !== null)
    setFileTextDraft(null);
  // A change to the inline prompt (not Setup opening on one) clears the
  // reason a file-to-inline switch was refused.
  const dismissError = useRef(onDismissError);
  dismissError.current = onDismissError;
  const previousSource = useRef(promptSource);
  useEffect(() => {
    if (previousSource.current !== promptSource && promptSource === 'inline')
      dismissError.current();
    previousSource.current = promptSource;
  }, [promptSource]);
  // The file is written when the person leaves the box or presses Enter,
  // so deleting a path to retype it never stores a part of it; a blank box
  // keeps the file the step has.
  const fileTextDirty = fileText !== promptFile;
  usePendingWorkflowField(fileTextDirty && fileText.trim() !== '');
  const commitFileText = (): void => {
    if (!fileTextDirty) return;
    if (fileText.trim() === '') {
      setFileText(promptFile);
      return;
    }
    onPromptFileChange(fileText);
  };
  const inlineDirty = inlineDraft !== null && inlineDraft.trim() !== '';
  // A save while a prompt is written here waits for it.
  usePendingWorkflowField(inlineDirty);
  // So does a file typed for "Read it from a file" until it's used.
  const fileDraftDirty = fileDraft !== null && fileDraft.trim() !== '';
  usePendingWorkflowField(fileDraftDirty);
  const applyInlineDraft = (): void => {
    if (inlineDraft === null || inlineDraft.trim() === '') return;
    if (onWriteHere(inlineDraft)) setInlineDraft(null);
  };
  const commitFileDraft = (): void => {
    if (fileDraft === null) return;
    const file = fileDraft.trim();
    if (file === '') return;
    if (onReadFromFile(file)) setFileDraft(null);
  };
  // The runner may read the other input: the prompt is shown, not
  // changeable, until that's resolved.
  const shownError =
    error ?? (collides ? ASK_AN_AGENT_REFUSALS.promptCollision : null);
  const disabled = hostDisabled || collides;
  const errorNode =
    shownError === null ? undefined : (
      <span className={REPLAY_BLOCK_CLASS}>{shownError}</span>
    );

  if (promptSource === 'file')
    return (
      <FormField
        label="Prompt"
        description={
          promptFileExpression
            ? 'The agent reads its prompt from this file. When the file resolves blank, it reads the prompt below instead.'
            : 'The agent reads its prompt from this file. The text box stays read-only while it does.'
        }
        error={
          errorNode ??
          (fileText.trim() === ''
            ? 'Enter the file to read, or write the prompt here instead. Until then, the step keeps its file.'
            : undefined)
        }
      >
        {(control) => (
          <Stack gap="inline">
            <TextInput
              {...control}
              mono
              aria-label="Prompt file"
              value={fileText}
              disabled={disabled}
              data-testid="ask-an-agent-setup-prompt-file"
              data-commit-on-blur={fileTextDirty ? 'dirty' : ''}
              onChange={(event): void => setFileText(event.target.value)}
              onBlur={commitFileText}
              onKeyDown={(event): void => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                commitFileText();
              }}
            />
            {fileTextDraft !== null ? (
              <div>
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={disabled}
                  data-testid="ask-an-agent-setup-prompt-file-discard"
                  // The box keeps focus, so leaving it doesn't write the
                  // path being thrown away.
                  onMouseDown={(event): void => event.preventDefault()}
                  onClick={(): void => {
                    // The step keeps the file it reads.
                    setFileTextDraft(null);
                    onDismissError();
                  }}
                >
                  Discard this edit
                </Button>
              </div>
            ) : null}
            {inlineDraft === null ? (
              promptFileExpression ? (
                <TextArea
                  aria-label="Fallback prompt"
                  rows={4}
                  value={prompt}
                  placeholder="Used when the file resolves blank"
                  disabled={disabled}
                  data-testid="ask-an-agent-setup-prompt"
                  onChange={(event): void => onPromptChange(event.target.value)}
                />
              ) : (
                <TextArea
                  aria-label="Prompt"
                  rows={4}
                  value={prompt}
                  placeholder="Read from the file"
                  disabled
                  data-testid="ask-an-agent-setup-prompt"
                />
              )
            ) : (
              <TextArea
                aria-label="Prompt"
                rows={4}
                value={inlineDraft}
                placeholder="Write the prompt. The step reads its file until you use it."
                disabled={disabled}
                data-testid="ask-an-agent-setup-prompt-draft"
                // Used only with "Use this prompt": a save meanwhile waits
                // for it, and "Keep reading the file" throws it away.
                {...(inlineDirty ? { 'data-workflow-field-unsaved': '' } : {})}
                onChange={(event): void => setInlineDraft(event.target.value)}
              />
            )}
            {toolbar}
            <div>
              {inlineDraft === null ? (
                <Button
                  variant="ghost"
                  size="compact"
                  disabled={disabled}
                  data-testid="ask-an-agent-setup-write-here"
                  onClick={(): void => {
                    // A step with an inline prompt switches at once; one
                    // without opens it to write first.
                    if (!onWriteHere()) setInlineDraft('');
                  }}
                >
                  Write it here instead
                </Button>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={disabled || !inlineDirty}
                    data-testid="ask-an-agent-setup-use-prompt"
                    onClick={applyInlineDraft}
                  >
                    Use this prompt
                  </Button>
                  <Button
                    variant="ghost"
                    size="compact"
                    onClick={(): void => {
                      setInlineDraft(null);
                      onDismissError();
                    }}
                  >
                    Keep reading the file
                  </Button>
                </div>
              )}
            </div>
          </Stack>
        )}
      </FormField>
    );

  return (
    <FormField label="Prompt" error={errorNode}>
      {(control) => (
        <Stack gap="inline">
          <TextArea
            {...control}
            rows={6}
            value={prompt}
            placeholder="What should the agent do?"
            disabled={disabled}
            data-testid="ask-an-agent-setup-prompt"
            onChange={(event): void => onPromptChange(event.target.value)}
          />
          {toolbar}
          {fileDraft === null ? (
            <div>
              <Button
                variant="ghost"
                size="compact"
                disabled={disabled}
                data-testid="ask-an-agent-setup-read-file"
                onClick={(): void => setFileDraft('')}
              >
                Read it from a file
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <TextInput
                mono
                aria-label="Prompt file"
                className="min-w-0 flex-1"
                value={fileDraft}
                placeholder="path/to/prompt.md"
                disabled={disabled}
                data-testid="ask-an-agent-setup-prompt-file-draft"
                {...(fileDraftDirty
                  ? { 'data-workflow-field-unsaved': '' }
                  : {})}
                onChange={(event): void => setFileDraft(event.target.value)}
                onKeyDown={(event): void => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitFileDraft();
                  }
                }}
              />
              <Button
                variant="secondary"
                size="compact"
                disabled={disabled || fileDraft.trim() === ''}
                data-testid="ask-an-agent-setup-use-file"
                onClick={commitFileDraft}
              >
                Use this file
              </Button>
              <Button
                variant="ghost"
                size="compact"
                onClick={(): void => setFileDraft(null)}
              >
                Cancel
              </Button>
            </div>
          )}
        </Stack>
      )}
    </FormField>
  );
}

function ResponseField({
  response,
  plan,
  disabled,
  error,
  onChange,
  onDismissError,
  draftKey,
  requiredOnly,
}: {
  /** Clears the reason shown for a draft that's been discarded. */
  readonly onDismissError: () => void;
  readonly response: AskAnAgentResponse;
  readonly plan: boolean;
  /** Every field must be required (a Codex model). */
  readonly requiredOnly: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  /** Writes the response: the schema text stored then, or null if refused. */
  readonly onChange: (next: AskAnAgentResponse) => string | null;
  readonly draftKey: object | undefined;
}): JSX.Element {
  // Rows are edited here and written once they are whole: a name typed
  // half-way, or used twice, waits with the reason.
  const [rows, setRows] = useStoredDraft(
    draftKey,
    'rows',
    response.kind === 'fields' ? response.fields : null,
  );
  // A schema started here, before it's written: arrays, nested objects or
  // an expression the rows can't show.
  const [schemaDraft, setSchemaDraft] = useStoredDraft(draftKey, 'schema');
  // The schema as stored, and the one this field last wrote or showed: one
  // changed from outside (the assistant, a YAML edit) starts the rows and
  // the editor again from what's stored, so older rows never write over it.
  const storedSchema = storedSchemaText(response);
  const [synced, setSynced] = useState(storedSchema);
  if (synced !== storedSchema) {
    setSynced(storedSchema);
    setRows(null);
    setSchemaDraft(null);
  }
  const write = (next: AskAnAgentResponse): boolean => {
    const written = onChange(next);
    if (written !== null) setSynced(written);
    return written !== null;
  };
  const shown: 'text' | 'fields' | 'schema' =
    response.kind === 'schema' || schemaDraft !== null
      ? 'schema'
      : response.kind === 'fields' || rows !== null
        ? 'fields'
        : 'text';
  const changeRows = (next: readonly AskAnAgentField[]): void => {
    setRows(next);
    write({ kind: 'fields', fields: next });
  };
  // Rows shown but refused (a blank or repeated name) aren't in the draft:
  // a save waits for them, and says why, rather than dropping them.
  const stored = response.kind === 'fields' ? response.fields : [];
  // Compared by content: the stored schema lists number-like names first,
  // whatever order the rows were added in.
  // Rows count only while they're shown: hidden ones never hold a save.
  const unsaved =
    shown === 'fields' &&
    rows !== null &&
    rows.length > 0 &&
    fieldsByName(rows) !== fieldsByName(stored);
  // Whether the editor holds text the step doesn't.
  const schemaUnsaved =
    shown === 'schema' && schemaDraft !== null && schemaDraft !== storedSchema;
  usePendingWorkflowField(unsaved || schemaUnsaved);

  return (
    <FormField
      label="Response"
      description={
        response.kind === 'schema'
          ? 'A response schema the fields can’t show. It stays as written.'
          : shown === 'schema'
            ? askAnAgentSchemaCheckedAtRun(schemaDraft ?? storedSchema)
              ? 'A JSON Schema for the response. Its expressions fill in more than values, so the run checks it once they’re filled in.'
              : 'A JSON Schema for the response, or an expression. Written once it isn’t blank.'
            : shown === 'fields'
              ? 'Later steps can use each field.'
              : 'The agent answers in text.'
      }
      error={
        error === null ? undefined : (
          <span className={REPLAY_BLOCK_CLASS}>{error}</span>
        )
      }
    >
      {() => (
        <Stack gap="inline">
          <SegmentedControl
            label="Response"
            semantics="radio"
            width="fill"
            dataTestId="ask-an-agent-setup-response"
            disabled={disabled}
            value={shown}
            options={[
              {
                value: 'text',
                label: 'Text',
                dataTestId: 'ask-an-agent-setup-response-text',
              },
              {
                value: 'fields',
                label: 'Fields',
                dataTestId: 'ask-an-agent-setup-response-fields',
                ...(plan
                  ? {
                      unavailable: true,
                      tooltip: 'A Plan step can’t return fields.',
                    }
                  : response.kind === 'schema'
                    ? {
                        unavailable: true,
                        tooltip:
                          'Set the response to Text first: fields would replace this schema.',
                      }
                    : {}),
              },
              {
                value: 'schema',
                label: 'Schema',
                dataTestId: 'ask-an-agent-setup-response-schema-mode',
                ...(plan
                  ? {
                      unavailable: true,
                      tooltip: 'A Plan step can’t return a schema.',
                    }
                  : {}),
              },
            ]}
            onChange={(next): void => {
              if (next === 'text') {
                if (write({ kind: 'text' })) {
                  setRows(null);
                  setSchemaDraft(null);
                }
                return;
              }
              if (next === 'schema') {
                if (shown === 'schema') return;
                // Row drafts not yet written are dropped, not kept hidden.
                setRows(null);
                // Starts from the fields the step has, if any.
                setSchemaDraft(
                  response.kind === 'fields'
                    ? writeAskAnAgentFields(response.fields)
                    : '',
                );
                return;
              }
              if (plan) {
                write({ kind: 'fields', fields: [] });
                return;
              }
              // Back from Schema, the rows start again from what's stored,
              // so an edit made there is never overwritten by older rows.
              if (shown === 'schema')
                setRows(response.kind === 'fields' ? response.fields : []);
              else setRows(rows ?? []);
              setSchemaDraft(null);
            }}
          />
          {shown === 'schema' ? (
            <TextArea
              aria-label="Response schema"
              mono
              rows={4}
              value={schemaDraft ?? storedSchema}
              placeholder='{"type":"object","properties":{…}}'
              disabled={disabled}
              data-testid="ask-an-agent-setup-response-schema"
              {...(schemaUnsaved ? { 'data-workflow-field-unsaved': '' } : {})}
              onChange={(event): void => {
                // Typed here first: blank text is kept as a draft (Text
                // removes a schema), and the editor stays open.
                const text = event.target.value;
                setSchemaDraft(text);
                if (text.trim() !== '') write({ kind: 'schema', text });
              }}
            />
          ) : null}
          {schemaUnsaved ? (
            <div>
              <Button
                variant="ghost"
                size="compact"
                disabled={disabled}
                data-testid="ask-an-agent-setup-response-schema-discard"
                onClick={(): void => {
                  // The step keeps the schema it has; the text typed here
                  // and its reason go.
                  setSchemaDraft(null);
                  onDismissError();
                }}
              >
                Discard this edit
              </Button>
            </div>
          ) : null}
          {shown === 'fields' ? (
            <FieldRows
              rows={rows ?? (response.kind === 'fields' ? response.fields : [])}
              disabled={disabled}
              unsaved={unsaved}
              requiredOnly={requiredOnly}
              onChange={changeRows}
            />
          ) : null}
        </Stack>
      )}
    </FormField>
  );
}

/**
 * A response field's name, written when the person leaves it or presses
 * Enter, so a rename is checked whole and never stored half-typed. A name
 * they changed is trimmed; one they only visited keeps its key exactly.
 */
function FieldNameInput({
  name,
  index,
  disabled,
  onCommit,
}: {
  readonly name: string;
  readonly index: number;
  readonly disabled: boolean;
  readonly onCommit: (name: string) => void;
}): JSX.Element {
  const [draft, setDraft] = useSeededDraft(name);
  const dirty = draft !== name;
  usePendingWorkflowField(dirty);
  const commitName = (): void => {
    if (!dirty) return;
    const trimmed = draft.trim();
    // Spaces alone don't rename a field: it keeps its name, and so its key.
    if (trimmed === name) {
      setDraft(name);
      return;
    }
    onCommit(trimmed === '' ? draft : trimmed);
  };
  return (
    <TextInput
      aria-label={`Field ${String(index + 1)} name`}
      mono
      className="min-w-0 flex-1"
      value={draft}
      placeholder="field_name"
      disabled={disabled}
      data-testid="ask-an-agent-setup-field-name"
      data-commit-on-blur={dirty ? 'dirty' : ''}
      onChange={(event): void => setDraft(event.target.value)}
      onBlur={commitName}
      onKeyDown={(event): void => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        commitName();
      }}
    />
  );
}

function FieldRows({
  rows,
  disabled,
  unsaved,
  requiredOnly,
  onChange,
}: {
  readonly rows: readonly AskAnAgentField[];
  readonly disabled: boolean;
  /** Every field must be required (a Codex model). */
  readonly requiredOnly: boolean;
  /** Rows shown that the draft doesn't hold yet. */
  readonly unsaved: boolean;
  readonly onChange: (next: readonly AskAnAgentField[]) => void;
}): JSX.Element {
  const replace = (index: number, row: AskAnAgentField): void =>
    onChange(rows.map((current, at) => (at === index ? row : current)));
  return (
    <Surface
      variant="outline"
      padding="tight"
      gap="item"
      data-testid="ask-an-agent-setup-fields"
      {...(unsaved ? { 'data-workflow-field-unsaved': '' } : {})}
    >
      {rows.map((row, index) => (
        <div
          // Rows have no identity of their own besides their place.
          key={index}
          className="flex flex-col gap-2"
          data-testid="ask-an-agent-setup-field"
        >
          <div className="flex items-center gap-2">
            <FieldNameInput
              name={row.name}
              index={index}
              disabled={disabled}
              onCommit={(name): void => replace(index, { ...row, name })}
            />
            <Button
              variant="ghost"
              size="compact"
              iconOnly
              aria-label={`Remove field ${String(index + 1)}`}
              disabled={disabled}
              onClick={(): void =>
                onChange(rows.filter((_, at) => at !== index))
              }
            >
              <CloseIcon size="sm" aria-hidden="true" />
            </Button>
          </div>
          <div className="flex items-center gap-3">
            <Select
              aria-label={`Field ${String(index + 1)} type`}
              className="min-w-0 flex-1"
              value={row.type}
              options={FIELD_TYPES}
              disabled={disabled}
              data-testid="ask-an-agent-setup-field-type"
              onValueChange={(value): void => {
                const type = FIELD_TYPES.find(
                  (option) => option.value === value,
                );
                if (type) replace(index, { ...row, type: type.value });
              }}
            />
            <span className="flex shrink-0 items-center gap-2 text-s fg-secondary">
              Required
              <ToggleSwitch
                checked={row.required}
                label={`Field ${String(index + 1)} required`}
                // Codex can't return an optional field; one already
                // optional can still be made required.
                disabled={disabled || (requiredOnly && row.required)}
                dataTestId="ask-an-agent-setup-field-required"
                onChange={(required): void =>
                  replace(index, { ...row, required })
                }
              />
            </span>
          </div>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="compact"
          disabled={disabled || rows.length >= ASK_AN_AGENT_MAX_FIELDS}
          data-testid="ask-an-agent-setup-add-field"
          onClick={(): void =>
            onChange([...rows, { name: '', type: 'string', required: true }])
          }
        >
          <PlusIcon size="sm" aria-hidden="true" />
          Add field
        </Button>
        {requiredOnly ? (
          <span className="text-xs fg-tertiary">
            Codex models need every field required.
          </span>
        ) : null}
        {rows.length >= ASK_AN_AGENT_MAX_FIELDS ? (
          <span className="text-xs fg-tertiary">
            {`Up to ${String(ASK_AN_AGENT_MAX_FIELDS)} fields. Write a larger schema as text.`}
          </span>
        ) : null}
      </div>
    </Surface>
  );
}

function LimitsFields({
  setup,
  harness,
  disabled,
  onChange,
}: {
  readonly setup: AskAnAgentSetupModel;
  readonly harness: AskAnAgentHarness;
  readonly disabled: boolean;
  readonly onChange: (
    key: string,
    value: WorkflowStepInputValue | undefined,
  ) => void;
}): JSX.Element {
  const kept = (text: string): ReactNode =>
    keptValue(text, 'Set by an expression, which only More inputs can change.');
  // Only Claude steps take a turn limit: elsewhere the field keeps what's
  // set and says so.
  const noTurnLimit = !askAnAgentMaxTurnsSettable(harness);
  return (
    <Stack gap="section">
      <FormField
        label="Most turns"
        description={
          setup.maxTurns.kind === 'other'
            ? kept(setup.maxTurns.text)
            : noTurnLimit
              ? 'Only Claude models limit turns, so this has no effect on this step’s model.'
              : 'How many turns the agent may take. 100 when not set.'
        }
      >
        {(control) => (
          <TextInput
            {...control}
            type="number"
            min="1"
            value={setup.maxTurns.kind === 'value' ? setup.maxTurns.value : ''}
            placeholder="100"
            disabled={
              disabled || setup.maxTurns.kind === 'other' || noTurnLimit
            }
            data-testid="ask-an-agent-setup-max-turns"
            onChange={(event): void => {
              const value = event.target.value;
              if (value === '') {
                onChange('max_turns', undefined);
                return;
              }
              const turns = Number(value);
              // Only a whole number of turns the action runs.
              if (Number.isInteger(turns) && turns > 0)
                onChange('max_turns', turns);
            }}
          />
        )}
      </FormField>
      <div className="flex items-center justify-between gap-3 text-s fg-primary">
        <div className="flex min-w-0 flex-col">
          Keep the session
          <span className="text-xs text-pretty fg-tertiary">
            {setup.persistSession.kind === 'other'
              ? kept(setup.persistSession.text)
              : 'A later step can resume this agent’s session. Claude only. Off doesn’t promise no session is kept: Claude may keep one to recover an interrupted step, and some Claude routes always keep it.'}
          </span>
        </div>
        <ToggleSwitch
          checked={
            setup.persistSession.kind === 'value' && setup.persistSession.value
          }
          label="Keep the session"
          disabled={disabled || setup.persistSession.kind === 'other'}
          dataTestId="ask-an-agent-setup-persist-session"
          onChange={(checked): void => onChange('persist_session', checked)}
        />
      </div>
      <FormField
        label="Fast mode"
        description={
          setup.fastMode.kind === 'other'
            ? kept(setup.fastMode.text)
            : askAnAgentFastModeDescription(harness)
        }
      >
        {() => (
          <SegmentedControl
            label="Fast mode"
            semantics="radio"
            width="fill"
            dataTestId="ask-an-agent-setup-fast-mode"
            disabled={disabled || setup.fastMode.kind === 'other'}
            value={
              setup.fastMode.kind === 'unset'
                ? 'default'
                : setup.fastMode.kind === 'value'
                  ? setup.fastMode.value
                    ? 'on'
                    : 'off'
                  : null
            }
            options={
              askAnAgentFastModeSettable(harness)
                ? FAST_MODE_OPTIONS
                : // A Claude step follows the run's setting: only Default
                  // can be chosen, so a stored value can still be cleared.
                  FAST_MODE_OPTIONS.map((option) =>
                    option.value === 'default'
                      ? option
                      : {
                          ...option,
                          unavailable: true,
                          tooltip:
                            'Only Codex steps can set their own fast mode.',
                        },
                  )
            }
            onChange={(value): void =>
              onChange(
                'fast_mode',
                value === 'default' ? undefined : value === 'on',
              )
            }
          />
        )}
      </FormField>
      <FormField
        label="Settings sources"
        description="Which Claude settings the agent loads: user, project and local, separated by commas. All three when not set."
      >
        {(control) => (
          <TextInput
            {...control}
            mono
            value={setup.settingSources}
            placeholder="user, project, local"
            disabled={disabled}
            data-testid="ask-an-agent-setup-setting-sources"
            onChange={(event): void =>
              onChange('setting_sources', event.target.value || undefined)
            }
          />
        )}
      </FormField>
    </Stack>
  );
}
