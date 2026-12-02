import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  Pipeline,
  PipelineScalar,
} from '@canopy/execution-engine/types/pipeline';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  getModelSource,
  getSupportedThinkingLevelsForModel,
  isTerminalBackedInterfaceMode,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { BotGlyph } from '@canopy/ui-shared';
import { Button, FieldError, Stack } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  START_CHAT_DESTINATION_INPUTS,
  START_CHAT_INPUTS,
  START_CHAT_REFUSALS,
  setStartChatRunIn,
  StartChatSetup,
  isWorkflowInputExpression,
  isLatestSetupStep,
  mergeMoreInputs,
  startChatEditedInputs,
  usePendingWorkflowField,
  useSetupDraft,
  type StartChatChatSettings,
  type StartChatPlace,
  type StartChatPostsToProps,
} from '@canopy/ui-app/workflows';
import { DesignerModelChoice } from './DesignerModelChoice';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  designerAgentAliases,
  designerAgentHarness,
  designerAgentModelId,
} from '@/lib/designerAgentHarness';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import { AutomationChatTargetPicker } from '../automations/AutomationChatTargetPicker';
import { projectPickerOption } from '../automations/form/projectPickerOption';
import { SearchableSelect } from '../shared/SearchableSelect';
import { KeyValueEditor } from './shared/KeyValueEditor';

/** Inputs a chat named by `chat_id` can't take (they shape a new chat). */
const NEW_CHAT_ONLY_INPUTS = [
  'new_chat',
  'interface_mode',
  'replace_empty_chat',
];

/**
 * More inputs taking a destination over with an expression, under the
 * rules Posts to and Run in keep: a project and the Orchestrator exclude
 * each other, and a named chat drops what only a new chat takes. Returns
 * the reason when one of those is itself an expression.
 */
function takeOverDestination(
  inputs: Record<string, PipelineScalar>,
  takenOver: readonly string[],
): Record<string, PipelineScalar> | string {
  const next = { ...inputs };
  const drop = (keys: readonly string[]): string | null => {
    for (const key of keys) {
      const value = next[key];
      if (value === undefined) continue;
      if (isWorkflowInputExpression(String(value)))
        return `${key} is set by an expression too. Remove it first.`;
      delete next[key];
    }
    return null;
  };
  // A task (and a chat in it) belongs to its place: a place decided when
  // the step runs takes a task decided then too.
  const placeTaken =
    takenOver.includes('project_id') || takenOver.includes('bot_id');
  // Attachment paths are read from the task's own files, whatever names the
  // chat: as Posts to refuses, so does a place or task changed here.
  if (
    (placeTaken || takenOver.includes('task_id')) &&
    String(next.attachment_paths ?? '').trim() !== ''
  )
    return START_CHAT_REFUSALS.attachmentsMove;
  const task = next.task_id;
  if (
    placeTaken &&
    !takenOver.includes('task_id') &&
    task !== undefined &&
    !isWorkflowInputExpression(String(task))
  )
    return 'A task belongs to its place. Set task_id from an expression first, then the place.';
  if (
    takenOver.includes('bot_id') &&
    String(next.mode ?? '')
      .trim()
      .toLowerCase() === 'steer'
  )
    return 'The Orchestrator’s chats can’t be steered. Change the mode first.';
  const problem =
    (takenOver.includes('project_id') ? drop(['bot_id']) : null) ??
    (takenOver.includes('bot_id') ? drop(['project_id']) : null) ??
    (takenOver.includes('chat_id') ? drop(NEW_CHAT_ONLY_INPUTS) : null);
  if (problem !== null) return problem;
  // A chat belongs to its task: one picked for a fixed task can't follow a
  // task decided when the step runs. It goes as Run in's default does, so
  // a steer mode goes with it, and inputs only a chat takes refuse.
  const chat = next.chat_id;
  if (
    takenOver.includes('task_id') &&
    !takenOver.includes('chat_id') &&
    chat !== undefined &&
    !isWorkflowInputExpression(String(chat))
  ) {
    const edit = setStartChatRunIn(next, { kind: 'default' });
    return edit.ok ? edit.inputs : edit.reason;
  }
  return next;
}

/** Inputs only a named chat takes (the action's `COMPOSER_INPUTS`). */
const CHAT_ONLY_INPUTS = [
  'attachments',
  'attachment_paths',
  'attachment_prompt_contexts',
  'file_references',
  'input_mode',
];

/**
 * A step whose named chat More inputs removed: a literal steer mode goes too
 * (it needs a chat), and inputs only a chat takes, or a mode decided when
 * the step runs, refuse the removal.
 */
function chatRemoval(
  inputs: Record<string, PipelineScalar>,
): Record<string, PipelineScalar> | string {
  const set = (key: string): boolean => String(inputs[key] ?? '').trim() !== '';
  if (CHAT_ONLY_INPUTS.some(set))
    return 'Inputs only a chat takes (attachments, file references, input mode) are set. Remove them first.';
  const mode = inputs.mode;
  if (mode === undefined) return inputs;
  if (isWorkflowInputExpression(String(mode)))
    return 'The mode is set by an expression and may need a chat. Change it first.';
  if (String(mode).trim().toLowerCase() !== 'steer') return inputs;
  const next = { ...inputs };
  delete next.mode;
  return next;
}

/** The Posts to choice for the Orchestrator. */
const ORCHESTRATOR_OPTION = 'orchestrator';
/** A project's Posts to choice, by its place in the list. */
const PROJECT_OPTION = 'project:';
/** A custom Bot's Posts to choice, by its place in the list (BOTS-15). */
const BOT_OPTION = 'bot:';
/** A saved custom Bot that is off, archived or deleted. */
const UNAVAILABLE_BOT_OPTION = 'bot-unavailable';

const CHAT_MISSING = 'That chat is no longer in this task. Pick another chat.';
const CHAT_CHECK_FAILED =
  'The chat’s settings couldn’t be read. Pick it again to retry.';

/** A Claude chat whose turns run in its terminal, as the host decides it. */
function isTerminalChat(tab: PersistedChatTab): boolean {
  const source = tab.model
    ? getModelSource(tab.model)
    : tab.providerType === 'claude' || tab.providerType === undefined
      ? 'claude-managed'
      : undefined;
  return (
    source === 'claude-managed' &&
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

/** The settings a chat keeps for itself, from its saved tab. */
async function loadChatSettings(
  workspaceId: string,
  worktreeId: string,
  chatId: string,
): Promise<StartChatChatSettings | undefined> {
  const loaded = await window.api.chat.loadTabs({
    projectId: workspaceId,
    worktreeId,
  });
  const tab = loaded.tabs.find(
    (candidate: PersistedChatTab) =>
      candidate.id === chatId && (candidate.kind ?? 'chat') === 'chat',
  );
  if (tab === undefined) return undefined;
  const thinking = tab.modelConfig?.thinkingLevel;
  return {
    terminal: isTerminalChat(tab),
    ...(tab.approvalMode !== undefined
      ? { approvalMode: tab.approvalMode }
      : {}),
    ...(tab.planMode !== undefined ? { planMode: tab.planMode } : {}),
    ...(thinking !== undefined ? { thinkingEffort: thinking } : {}),
  };
}

/** Where a value set by an expression comes from. */
function ExpressionValue({
  text,
  replaceable,
}: {
  readonly text: string;
  readonly replaceable: boolean;
}): JSX.Element {
  return (
    <span className="text-xs text-pretty fg-tertiary">
      Filled in when the workflow runs, from {/* Authored: never recorded. */}
      <span className={REPLAY_BLOCK_CLASS}>{text}</span>.{' '}
      {replaceable
        ? 'Picking one replaces it.'
        : 'Only More inputs can change it.'}
    </span>
  );
}

function PostsTo({
  step,
  setup,
  setPlace,
  reportError,
  choosingChat,
  disabled,
}: StartChatPostsToProps & { readonly step: object }): ReactNode {
  const projects = useProjectsStore((state) => state.projects);
  // Every active custom Bot while Bots are on in Labs (BOTS-15); `null`
  // while they are off, so the picker lists what it did before Bots.
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  // A place picked but not yet written: a chat belongs to its task, and a
  // task to its place, so a new place waits for its task and, for Existing
  // chat, a new task waits for its chat. Kept for the step across a card
  // switch, as Setup's other drafts are.
  const [draft, setDraft] = useSetupDraft(step, 'placeDraft');
  // The chat whose settings are being read: nothing else is picked
  // meanwhile, and only the latest pick is used, for the step as it is then.
  const [checking, setChecking] = useState(false);
  const picks = useRef(0);
  // Where the step posts, as a pick sees it: a pick still being checked
  // when it changes (in More inputs) is for a place that's gone.
  const destination = JSON.stringify([
    setup.target,
    setup.task,
    // A chat set by an expression (More inputs) is a new destination; one
    // Run in clears, or Posts to picks with its task, isn't.
    setup.runIn.kind === 'existing' && setup.runIn.chat.kind === 'expression'
      ? setup.runIn.chat
      : null,
  ]);
  const latest = useRef({
    step,
    setPlace,
    reportError,
    choosingChat,
    destination,
  });
  latest.current = { step, setPlace, reportError, choosingChat, destination };
  // Where the step posts changed some other way (More inputs): a place
  // picked here, and a chat being checked for it, were for the old one.
  const shownDestination = useRef(destination);
  useEffect(() => {
    if (shownDestination.current === destination) return;
    shownDestination.current = destination;
    picks.current += 1;
    setChecking(false);
    setDraft(null);
  }, [destination, setDraft]);
  // A pick still being checked when Setup closes is dropped: its setters
  // write to wherever the step was.
  useEffect(() => {
    const counter = picks;
    return (): void => {
      counter.current += 1;
    };
  }, []);
  // So is one still being checked when Run in leaves Existing chat: coming
  // back to it doesn't revive the pick.
  useEffect(() => {
    if (choosingChat) return;
    picks.current += 1;
    setChecking(false);
  }, [choosingChat]);
  const live = draft;
  // A chat being checked holds a save too: the pick lands once it's read.
  const pending = live !== null || checking;
  usePendingWorkflowField(pending);

  const saved = setup.target;
  const savedId =
    saved.kind !== 'unset' && saved.id.kind === 'value' ? saved.id.value : null;
  const target =
    live?.target ??
    (saved.kind !== 'unset' && savedId !== null
      ? { kind: saved.kind, id: savedId }
      : null);
  // Projects are listed by position, not by id: an id can carry a
  // project's name, and the picker writes ids into the page.
  const projectAt = (id: string): number =>
    projects.findIndex((project) => project.id === id);
  const botAt = (id: string): number =>
    (bots ?? []).findIndex((bot) => bot.botId === id);
  const selected =
    target === null
      ? ''
      : target.kind === 'bot'
        ? target.id === APP_ADVISOR_BOT_ID
          ? ORCHESTRATOR_OPTION
          : botAt(target.id) >= 0
            ? `${BOT_OPTION}${String(botAt(target.id))}`
            : UNAVAILABLE_BOT_OPTION
        : projectAt(target.id) >= 0
          ? `${PROJECT_OPTION}${String(projectAt(target.id))}`
          : '';
  // The picker lists the Orchestrator's Work Entries under its project id.
  const workspaceId =
    target === null
      ? ''
      : target.kind === 'bot'
        ? target.id === APP_ADVISOR_BOT_ID
          ? APP_ADVISOR_PROJECT_ID
          : ''
        : target.id;
  const savedTask = setup.task.kind === 'value' ? setup.task.value : '';
  const task =
    live === null
      ? savedTask
      : (live.taskId ?? (live.target !== undefined ? '' : savedTask));
  const chat =
    live === null &&
    setup.runIn.kind === 'existing' &&
    setup.runIn.chat.kind === 'value'
      ? setup.runIn.chat.value
      : '';
  // A chat set by an expression is chosen when the step runs, so a new
  // task doesn't wait for one.
  const waitsForChat =
    choosingChat &&
    !(
      setup.runIn.kind === 'existing' && setup.runIn.chat.kind === 'expression'
    );
  const commit = (place: StartChatPlace): void => {
    if (setPlace(place)) setDraft(null);
  };
  // A task that waited for its chat is written once Run in no longer needs
  // one (or dropped, with the reason, if the step refuses it). Only a
  // draft that waited for a chat settles, and only once Run in has left
  // Existing chat: a card shown again restores Existing chat first.
  // Never once the place changed some other way: that drops the draft.
  const settles =
    !waitsForChat &&
    shownDestination.current === destination &&
    live !== null &&
    live.waitsForChat === true &&
    live.taskId !== undefined
      ? live
      : null;
  useEffect(() => {
    if (settles === null || settles.taskId === undefined) return;
    latest.current.setPlace({
      ...(settles.target !== undefined ? { target: settles.target } : {}),
      taskId: settles.taskId,
    });
    setDraft(null);
  }, [settles, setDraft]);

  const pickTarget = (next: { kind: 'project' | 'bot'; id: string }): void => {
    reportError(null);
    if (savedId !== null && saved.kind === next.kind && savedId === next.id) {
      setDraft(null);
      return;
    }
    // A custom Bot starts its own task each run, so it takes the place at
    // once with no task (and so no chat in one).
    if (next.kind === 'bot' && next.id !== APP_ADVISOR_BOT_ID)
      commit({ target: next, taskId: '' });
    // A step with no task yet takes the place at once.
    else if (setup.task.kind === 'unset') commit({ target: next });
    else setDraft({ target: next });
  };

  const pickChat = (worktreeId: string, chatId: string): void => {
    const pick = picks.current + 1;
    picks.current = pick;
    const origin = step;
    const place = live;
    const pickedFor = destination;
    setChecking(true);
    reportError(null);
    void loadChatSettings(workspaceId, worktreeId, chatId)
      .then(
        (settings) => settings ?? CHAT_MISSING,
        () => CHAT_CHECK_FAILED,
      )
      .then((outcome) => {
        if (pick !== picks.current) return;
        setChecking(false);
        const current = latest.current;
        // The step changed some other way (undo, another card), or Run in
        // left Existing chat, meanwhile: the pick no longer applies.
        if (
          !isLatestSetupStep(origin, current.step) ||
          !current.choosingChat ||
          current.destination !== pickedFor
        )
          return;
        if (typeof outcome === 'string') {
          current.reportError(outcome);
          return;
        }
        if (
          current.setPlace({
            ...(place?.target !== undefined ? { target: place.target } : {}),
            taskId: worktreeId,
            chat: { chatId, settings: outcome },
          })
        )
          setDraft(null);
      });
  };

  return (
    <Stack
      gap="inline"
      // A blocked save opens Setup to the place waiting here.
      data-workflow-field-unsaved={pending ? '' : undefined}
    >
      <fieldset
        disabled={disabled || checking}
        className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
      >
        <SearchableSelect
          value={selected}
          options={[
            {
              id: ORCHESTRATOR_OPTION,
              label: 'Orchestrator',
              ...(bots !== null
                ? { badge: <BotGlyph value={{ kind: 'default' }} size="xs" /> }
                : {}),
            },
            ...(bots ?? []).map((bot, index) => ({
              id: `${BOT_OPTION}${String(index)}`,
              label: bot.name,
              badge: <BotGlyph value={bot.glyph} size="xs" />,
              // A Bot's name is user-authored.
              maskInReplay: true,
            })),
            ...projects.map((project, index) => {
              const option = projectPickerOption(project);
              return {
                ...option,
                id: `${PROJECT_OPTION}${String(index)}`,
                // A project's icon can be its owner's avatar.
                badge: (
                  <span className={REPLAY_BLOCK_CLASS}>{option.badge}</span>
                ),
              };
            }),
          ]}
          onChange={(id): void => {
            if (id === ORCHESTRATOR_OPTION) {
              pickTarget({ kind: 'bot', id: APP_ADVISOR_BOT_ID });
              return;
            }
            const bot = id.startsWith(BOT_OPTION)
              ? bots?.[Number(id.slice(BOT_OPTION.length))]
              : undefined;
            if (bot !== undefined) {
              pickTarget({ kind: 'bot', id: bot.botId });
              return;
            }
            const project = id.startsWith(PROJECT_OPTION)
              ? projects[Number(id.slice(PROJECT_OPTION.length))]
              : undefined;
            if (project !== undefined)
              pickTarget({ kind: 'project', id: project.id });
          }}
          selectedFallback={{
            id: UNAVAILABLE_BOT_OPTION,
            label: 'Unavailable Bot',
          }}
          placeholder={
            bots !== null ? 'Pick a Bot or project' : 'Pick a project'
          }
          searchPlaceholder={
            bots !== null ? 'Search Bots and projects' : 'Search projects'
          }
          emptyListMessage={
            bots !== null
              ? 'No matching Bots or projects'
              : 'No matching projects'
          }
          disabled={disabled || checking}
          testId="start-chat-setup-posts-to"
        />
        {live === null &&
        saved.kind !== 'unset' &&
        saved.id.kind === 'expression' ? (
          <ExpressionValue text={saved.id.text} replaceable />
        ) : null}
        {live === null && setup.task.kind === 'expression' ? (
          <ExpressionValue text={setup.task.text} replaceable />
        ) : null}
        {setup.runIn.kind === 'existing' &&
        setup.runIn.chat.kind === 'expression' ? (
          <ExpressionValue text={setup.runIn.chat.text} replaceable={false} />
        ) : null}
        {workspaceId !== '' ? (
          <AutomationChatTargetPicker
            workspaceId={workspaceId}
            // Run in decides between a new and an existing chat: the chats
            // are listed only for Existing chat, without New chat.
            showChat={choosingChat}
            offerNewChat={false}
            positionalIds
            // Run in says where a run posts.
            showSummary={false}
            value={
              task === ''
                ? undefined
                : { workspaceId, worktreeId: task, chatId: chat }
            }
            onChange={(next): void => {
              if (next === undefined) return;
              if (next.worktreeId !== task) {
                reportError(null);
                // A chat belongs to its task: a new task waits for its chat.
                if (waitsForChat)
                  setDraft({
                    ...(live?.target !== undefined
                      ? { target: live.target }
                      : {}),
                    taskId: next.worktreeId,
                    waitsForChat: true,
                  });
                else
                  commit({
                    ...(live?.target !== undefined
                      ? { target: live.target }
                      : {}),
                    taskId: next.worktreeId,
                  });
                return;
              }
              if (!choosingChat || next.chatId === '' || next.chatId === chat)
                return;
              // The chat's settings decide whether the step can post there;
              // they're read before the pick is written.
              pickChat(next.worktreeId, next.chatId);
            }}
          />
        ) : null}
      </fieldset>
      {checking ? (
        <span className="text-xs fg-tertiary">Checking the chat…</span>
      ) : null}
      {live !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-pretty fg-tertiary">
            {waitsForChat
              ? 'Pick a chat in the task to post there.'
              : 'Pick a task to post there.'}
          </span>
          <Button
            variant="ghost"
            size="compact"
            data-testid="start-chat-setup-posts-to-discard"
            onClick={(): void => {
              // A chat still being checked for the dropped place is dropped
              // with it.
              picks.current += 1;
              setChecking(false);
              setDraft(null);
              reportError(null);
            }}
          >
            Keep the current place
          </Button>
        </div>
      ) : null}
    </Stack>
  );
}

/**
 * A Start chat step's Setup in the desktop Designer (CAN-7836 phase 04):
 * the shared layout, with the desktop's project and chat pickers and model
 * picker, and today's key/value editor for More inputs.
 */
export function DesignerStartChatSetup({
  pipeline,
  step,
  literalApplies,
  inputs,
  onInputsChange,
  readonly,
  action,
}: {
  readonly pipeline: Pipeline;
  /** The step being set up, as it is now: a chat check belongs to it. */
  readonly step: object;
  /** The executor keeps a literal message only for the canonical action. */
  readonly literalApplies: boolean;
  readonly inputs: Record<string, PipelineScalar>;
  readonly onInputsChange: (next: Record<string, PipelineScalar>) => void;
  readonly readonly: boolean;
  readonly action: ReactNode;
}): JSX.Element {
  const [moreError, setMoreError] = useState<string | null>(null);
  const moreErrorId = useId();
  // What More inputs edits is decided when Setup opens (or the step is
  // replaced some other way), so a row being edited there stays even once
  // its value is no longer an expression.
  const [opened, setOpened] = useState(() => ({
    step,
    edited: startChatEditedInputs(inputs),
  }));
  let frozen = opened.edited;
  if (!isLatestSetupStep(opened.step, step)) {
    frozen = startChatEditedInputs(inputs);
    setOpened({ step, edited: frozen });
  }
  // References added since Setup opened take the message with them at once:
  // they're offsets into its text.
  const referenced =
    inputs.text_references !== undefined &&
    String(inputs.text_references).trim() !== '';
  const edited: ReadonlySet<string> = referenced
    ? new Set([...frozen].filter((key) => key !== 'text'))
    : frozen;
  const held = new Set(START_CHAT_INPUTS.filter((key) => !edited.has(key)));
  const more = Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !edited.has(key)),
  );
  // The saved settings of the chat the step posts to, so a setting changed
  // later is checked against them. Unread (a failed read), the host checks
  // the send when it runs.
  const postsIn = String(inputs.bot_id ?? '').trim();
  const chatWorkspace =
    postsIn !== ''
      ? postsIn === APP_ADVISOR_BOT_ID
        ? APP_ADVISOR_PROJECT_ID
        : ''
      : String(inputs.project_id ?? '').trim();
  const chatTask = String(inputs.task_id ?? '').trim();
  const chatId = String(inputs.chat_id ?? '').trim();
  const chatKey =
    chatWorkspace === '' ||
    chatTask === '' ||
    chatId === '' ||
    [chatWorkspace, chatTask, chatId].some((part) => part.includes('${{'))
      ? ''
      : JSON.stringify([chatWorkspace, chatTask, chatId]);
  // `settings: null` is a chat whose settings couldn't be read.
  const [chatSettings, setChatSettings] = useState<{
    readonly key: string;
    readonly settings: StartChatChatSettings | null;
  } | null>(null);
  useEffect(() => {
    if (chatKey === '') return undefined;
    let current = true;
    // A chat that's gone, or a read that fails, unlocks the settings; the
    // host checks the send when it runs.
    void loadChatSettings(chatWorkspace, chatTask, chatId).then(
      (settings) => {
        if (current)
          setChatSettings({ key: chatKey, settings: settings ?? null });
      },
      () => {
        if (current) setChatSettings({ key: chatKey, settings: null });
      },
    );
    return (): void => {
      current = false;
    };
  }, [chatKey, chatWorkspace, chatTask, chatId]);
  const model = inputs.model;
  const modelId =
    typeof model === 'string' && model.trim() !== ''
      ? designerAgentModelId(pipeline, model)
      : null;
  return (
    <StartChatSetup
      inputs={inputs}
      onInputsChange={(next): void => {
        // A place picked over one More inputs took (an expression) is the
        // picker's again.
        // So is one it removed (a project, when it picks the Orchestrator).
        const regained = START_CHAT_DESTINATION_INPUTS.filter(
          (key) =>
            !edited.has(key) &&
            next[key] !== inputs[key] &&
            (next[key] === undefined ||
              !isWorkflowInputExpression(String(next[key]))),
        );
        if (regained.length > 0)
          setOpened((current) => ({
            ...current,
            edited: new Set([...current.edited, ...regained]),
          }));
        onInputsChange(next);
      }}
      readonly={readonly}
      heldInputs={held}
      draftKey={step}
      literalApplies={literalApplies}
      {...(chatSettings !== null &&
      chatSettings.key === chatKey &&
      chatSettings.settings !== null
        ? { chatSettings: chatSettings.settings }
        : {})}
      chatSettingsPending={
        chatKey !== '' &&
        (chatSettings === null || chatSettings.key !== chatKey)
      }
      modelAliases={(designerAgentAliases(pipeline).model_aliases ?? []).map(
        (alias) => alias.id.trim(),
      )}
      runsOnClaude={(named): boolean | undefined => {
        const harness = designerAgentHarness(pipeline, named);
        return harness === 'unknown' ? undefined : harness === 'claude';
      }}
      renderPostsTo={(props) => <PostsTo {...props} step={step} />}
      renderModelPicker={({ model: current, select, disabled }) => (
        <DesignerModelChoice
          pipeline={pipeline}
          model={current}
          select={select}
          defaultLabel="Default model"
          tooltip="Model the chat runs on"
          disabled={disabled}
        />
      )}
      thinkingLevels={getSupportedThinkingLevelsForModel(modelId ?? undefined)}
      moreInputs={
        <Stack gap="inline">
          <KeyValueEditor
            value={more}
            onChange={(shown) => {
              // A destination given an expression here (an earlier step's
              // output) is taken over by More inputs; Posts to sets only
              // what it can pick.
              const takenOver = START_CHAT_DESTINATION_INPUTS.filter(
                (key) =>
                  edited.has(key) &&
                  !(key in more) &&
                  isWorkflowInputExpression(String(shown[key] ?? '')),
              );
              const editable = new Set(
                [...edited].filter((key) => !takenOver.includes(key)),
              );
              const merged = mergeMoreInputs(inputs, editable, shown);
              // Any other key the layout edits is set above, never here.
              setMoreError(
                merged === null
                  ? 'That input is set above. To set it from an expression, enter the expression first.'
                  : null,
              );
              if (merged === null) return;
              // A destination taken over keeps the rules Posts to and Run
              // in keep: one place, and a chat only where a chat is named.
              // An expression More inputs already edits, changed here, gets
              // the same guards as one taken over.
              // Whatever its new value: a literal task is a new task too.
              const changed = START_CHAT_DESTINATION_INPUTS.filter(
                (key) =>
                  !takenOver.includes(key) &&
                  merged[key] !== undefined &&
                  merged[key] !== inputs[key],
              );
              let next = takeOverDestination(merged, [
                ...takenOver,
                ...changed,
              ]);
              if (typeof next === 'string') {
                setMoreError(next);
                return;
              }
              // Whatever More inputs writes, a step keeps a place and a task:
              // removing one leaves a step every run refuses.
              const has = (
                values: Record<string, PipelineScalar>,
                key: string,
              ): boolean => String(values[key] ?? '').trim() !== '';
              const hadPlace =
                has(inputs, 'project_id') || has(inputs, 'bot_id');
              const hasPlace = has(next, 'project_id') || has(next, 'bot_id');
              if (
                (hadPlace && !hasPlace) ||
                (has(inputs, 'task_id') && !has(next, 'task_id'))
              ) {
                setMoreError(
                  'A step needs a place and a task. Pick them in Posts to, or set them here from an expression.',
                );
                return;
              }
              // A chat removed here goes as Run in's default takes it: a steer
              // mode goes with it, and inputs only a chat takes refuse.
              if (has(inputs, 'chat_id') && !has(next, 'chat_id')) {
                const refusal = chatRemoval(next);
                if (typeof refusal === 'string') {
                  setMoreError(refusal);
                  return;
                }
                next = refusal;
              }
              // Whatever More inputs writes, a step posts to one place.
              if (
                String(next.project_id ?? '').trim() !== '' &&
                String(next.bot_id ?? '').trim() !== ''
              ) {
                setMoreError(
                  'A step posts to a project or the Orchestrator, not both. Remove one first.',
                );
                return;
              }
              onInputsChange(next);
              if (takenOver.length > 0)
                setOpened((current) => ({
                  ...current,
                  edited: new Set(
                    [...current.edited].filter(
                      (key) => !takenOver.includes(key),
                    ),
                  ),
                }));
            }}
            readonly={readonly}
          />
          {moreError !== null ? (
            <FieldError id={moreErrorId}>{moreError}</FieldError>
          ) : null}
        </Stack>
      }
      moreInputsCount={Object.keys(more).length}
      action={action}
    />
  );
}
