import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  accountMcpPinnedRef,
  accountMcpPinnedServerKey,
  chatSurfaceUsesGlobalPluginDefaults,
  effectiveChatPluginSelections,
  legacyAccountMcpConnectionId,
  projectDefaultsForChat,
  subtractPluginSelections,
  unionPluginSelections,
  withoutAccountsPickedOver,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { pluginChoicesSaveFailureMessage } from '@canopy/desktop-shared/lib/pipeline-preference-save';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineInfo,
  PipelineInputValue,
  PipelinePluginCollectionPreference,
  PipelinePluginDefaultPreviewItem,
  PipelinePreferenceLocator,
  ResolvePluginCollectionsRequest,
} from '@canopy/execution-engine/types/pipeline';
import type { McpServerRef } from '@canopy/protocol/mcp-servers';
import {
  PipelineInputValidationError,
  resolvePipelineInputs,
} from '@canopy/execution-engine/pipelines/input-values';
import {
  withAutomationSendAs,
  type AutomationSendAsConnector,
} from '@canopy/ui-app/capability';
import type { UsePipelineEditorReturn } from '@/hooks/usePipelineEditor';
import { derivePipelinePreferenceLocator } from '@/lib/pipelinePluginCollections';
import { useAutomationsStore } from '@/stores/automationsStore';
import {
  resolvePipelineTriggerInputs,
  scheduleInputTrigger,
} from '@/lib/pipelineTriggerInputs';
import {
  emptyCollectionPreference,
  matchedDefaultPlugins,
  pluginCollectionUsers,
  stepSendAsPlugins,
  stepSendAsSelections,
  stepSendAsSource,
  stepSendAsTarget,
  withStepPluginSelections,
  withStepSendAsCollection,
  type StepSendAsChat,
  type StepSendAsSource,
  type StepSendAsTarget,
} from '@/lib/pipelineStepSendAs';
import type { PreparedPipelineDiscard } from '../../pipeline/usePipelineEditorSession';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  connectorScopeForOwner,
  isClaudeTerminalBackedChatTab,
} from '@/stores/chat/tab-utils';
import { useGlobalPluginDefaultsStore } from '@/stores/globalPluginDefaultsStore';
import {
  useSendAsConnectorLists,
  useScheduledBotPluginDefaults,
  type SendAsSelections,
} from '../../automations/form/useAutomationSendAs';

export interface WorkflowSendAsStep {
  readonly connectors: readonly AutomationSendAsConnector[];
  readonly onChange: (serverKey: string, configId: string) => void;
  readonly disabled: boolean;
  readonly notes: readonly string[];
}

export type WorkflowSendAsSaveResult =
  | { readonly ok: true; readonly written: boolean }
  | { readonly ok: false; readonly message: string };

interface SendStepLocation {
  readonly jobId: string;
  readonly stepIndex: number;
}

const PACKAGE_PINNED_STEP_NOTE =
  "This workflow came with its automation, and changing this step's plugin choices would stop its runs. Ask its publisher for a version whose step has a plugin collection.";

export interface WorkflowSendAs {
  readonly step: (
    jobId: string,
    stepIndex: number,
  ) => WorkflowSendAsStep | undefined;
  readonly unchosenSteps: readonly SendStepLocation[];
  readonly pinnedUnchosenSteps: readonly SendStepLocation[];
  readonly checking: boolean;
  readonly resolutionFailed: boolean;
  readonly discoveryIncomplete: boolean;
  readonly retryResolution: () => void;
  readonly dirty: boolean;
  readonly save: (
    info: PipelineInfo | null,
  ) => Promise<WorkflowSendAsSaveResult>;
  readonly discard: () => void;
  readonly captureDiscardCheck: () => () => boolean;
  readonly prepareDiscard: (
    pipeline: Pipeline,
    info: PipelineInfo,
    inputValues: Readonly<Record<string, string>> | undefined,
    schedules: NonNullable<
      ResolvePluginCollectionsRequest['expectedSavedWorkflow']
    >['schedules'],
    retainedScheduleInputs?: Readonly<Record<string, string>>,
  ) => Promise<PreparedPipelineDiscard>;
}

interface SendStep extends SendStepLocation {
  readonly source: StepSendAsSource;
  readonly target: StepSendAsTarget;
  readonly plugins: ReturnType<typeof stepSendAsPlugins>;
  readonly pluginsCollectionId?: string;
}

interface ChatTabState {
  readonly selections?: ChatTabPluginSelections;
  readonly disabled?: PluginSelectionTombstones;
  readonly inheritedPluginDefaultsVersion?: number;
  readonly terminal: boolean;
}

type Preferences = Record<string, PipelinePluginCollectionPreference>;

interface SendAsChoice {
  readonly configId: string;
  readonly accounts: readonly string[];
  readonly legacyServerIds: readonly string[];
  readonly pin?: McpServerRef;
}

type Choices = Record<string, Record<string, SendAsChoice>>;

function withChoice(
  selections: ChatTabPluginSelections,
  serverKey: string,
  choice: SendAsChoice,
): ChatTabPluginSelections {
  const legacy = new Set(choice.legacyServerIds);
  const refs = selections.mcpServerRefs ?? [];
  const kept = refs.filter((ref) => !legacy.has(ref.serverId));
  const next = withAutomationSendAs(
    kept.length === refs.length
      ? selections
      : { ...selections, mcpServerRefs: kept },
    serverKey,
    choice.configId,
    choice.accounts,
  );
  const { pin } = choice;
  if (!pin) return next;
  return {
    ...next,
    mcpServerRefs: (next.mcpServerRefs ?? []).map((ref) =>
      !ref.owner &&
      ref.serverId === serverKey &&
      ref.configId === choice.configId
        ? pin
        : ref,
    ),
  };
}

function withChoices(
  preference: PipelinePluginCollectionPreference | undefined,
  choices: Record<string, SendAsChoice> | undefined,
): PipelinePluginCollectionPreference | undefined {
  if (!choices) return preference;
  const base = preference ?? emptyCollectionPreference();
  return {
    ...base,
    extraSelections: Object.entries(choices).reduce(
      (selections, [serverKey, choice]) =>
        withChoice(selections, serverKey, choice),
      base.extraSelections,
    ),
  };
}

const PLUGINS_COLLECTION_PREFIX = '__send_as_plugins_';

const SAVE_FAILED = "The account this workflow sends as wasn't saved.";

const chatKey = (chat: StepSendAsChat): string =>
  `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`;

function sendSteps(
  pipeline: Pipeline | null,
  inputValues: Readonly<Record<string, string>> | undefined,
  scheduled: boolean,
): { steps: SendStep[]; discoveryIncomplete: boolean } {
  if (!pipeline) return { steps: [], discoveryIncomplete: false };
  const { inputDefs } = resolvePipelineTriggerInputs(
    pipeline,
    scheduled ? scheduleInputTrigger(pipeline) : 'dispatch',
  );
  let resolvedInputs: Record<string, PipelineInputValue> = {};
  let absentInputs: string[] = [];
  try {
    resolvedInputs = resolvePipelineInputs(inputDefs, inputValues);
    absentInputs = Object.keys(inputDefs).filter(
      (key) => !Object.prototype.hasOwnProperty.call(resolvedInputs, key),
    );
  } catch (error) {
    if (!(error instanceof PipelineInputValidationError)) throw error;
  }
  const declared = new Set(
    (pipeline.plugin_collections ?? []).map((collection) =>
      collection.id.trim(),
    ),
  );
  let plugins = 0;
  const pluginsCollectionId = (): string => {
    let id = `${PLUGINS_COLLECTION_PREFIX}${plugins++}`;
    while (declared.has(id)) id = `${PLUGINS_COLLECTION_PREFIX}${plugins++}`;
    return id;
  };
  let discoveryIncomplete = false;
  const steps = Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
    job.steps.flatMap((step, stepIndex): SendStep[] => {
      const selectedPlugins = stepSendAsPlugins(
        step,
        resolvedInputs,
        absentInputs,
      );
      const target = stepSendAsTarget(step, resolvedInputs, absentInputs);
      discoveryIncomplete ||=
        selectedPlugins.unresolved === true || target.unresolved === true;
      const source = stepSendAsSource(
        step,
        pipeline,
        resolvedInputs,
        scheduled,
        absentInputs,
      );
      if (!source) return [];
      return [
        {
          jobId,
          stepIndex,
          source,
          target,
          plugins: selectedPlugins,
          ...(selectedPlugins.portable.length > 0
            ? {
                pluginsCollectionId: pluginsCollectionId(),
              }
            : {}),
        },
      ];
    }),
  );
  return { steps, discoveryIncomplete };
}

function collectionResolutionKey(
  pipeline: Pipeline | null,
  steps: readonly SendStep[],
  locator: PipelinePreferenceLocator | undefined,
): string {
  return JSON.stringify([
    locator ?? null,
    pipeline?.plugin_collections ?? [],
    steps.map((entry) => [entry.pluginsCollectionId, entry.plugins.portable]),
  ]);
}

function resolvablePipeline(
  pipeline: Pipeline,
  steps: readonly SendStep[],
): Pipeline {
  const synthetic = steps.flatMap((step) =>
    step.pluginsCollectionId !== undefined
      ? [
          {
            id: step.pluginsCollectionId,
            name: step.pluginsCollectionId,
            defaults: step.plugins.portable,
          },
        ]
      : [],
  );
  return synthetic.length === 0
    ? pipeline
    : {
        ...pipeline,
        plugin_collections: [
          ...(pipeline.plugin_collections ?? []),
          ...synthetic,
        ],
      };
}

function tombstoneSelections(
  tombstones: PluginSelectionTombstones,
): ChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    ...tombstones,
  };
}

function inheritedSelections(
  target: StepSendAsTarget,
  project: SidebarItem | undefined,
  chats: ReadonlyMap<string, ChatTabState>,
  global: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  const chat = target.chat ? chats.get(chatKey(target.chat)) : undefined;
  const defaults = projectDefaultsForChat(
    chat,
    project?.defaultPluginSelections,
  );
  if (
    global &&
    target.projectId &&
    chatSurfaceUsesGlobalPluginDefaults(target.projectId)
  ) {
    return effectiveChatPluginSelections({
      local: chat?.selections,
      projectDefaults: defaults,
      global,
      projectTombstones: project?.disabledGlobalPluginSelections,
      chatTombstones: chat?.disabled,
      connectorScope: connectorScopeForOwner(project?.owner),
    });
  }
  const layered =
    defaults && chat?.disabled
      ? subtractPluginSelections(defaults, tombstoneSelections(chat.disabled))
      : defaults;
  if (!chat?.selections) return layered;
  const under = withoutAccountsPickedOver(layered, chat.selections);
  return under
    ? unionPluginSelections(under, chat.selections)
    : chat.selections;
}

export function useWorkflowSendAs({
  editor,
  pipeline,
  info,
  inputValues,
  scheduleOverrides,
  agentGranted = false,
  packagePinned = false,
  scheduled = false,
  skipCollections,
  active,
}: {
  readonly editor?: UsePipelineEditorReturn;
  readonly pipeline: Pipeline | null;
  readonly info: PipelineInfo | null;
  readonly inputValues?: Readonly<Record<string, string>>;
  readonly scheduleOverrides?: ReadonlyMap<string, readonly string[]>;
  readonly agentGranted?: boolean;
  readonly packagePinned?: boolean;
  readonly scheduled?: boolean;
  readonly skipCollections?: ReadonlySet<string>;
  readonly active: boolean;
}): WorkflowSendAs {
  const { steps, discoveryIncomplete } = useMemo(
    () => sendSteps(active ? pipeline : null, inputValues, scheduled),
    [active, pipeline, inputValues, scheduled],
  );
  const live = steps.length > 0;
  const newChatBots = useMemo(
    () =>
      scheduled
        ? steps.flatMap(({ target }) =>
            target.newBotChat === undefined ? [] : [target.newBotChat],
          )
        : [],
    [scheduled, steps],
  );
  const {
    defaults: botDefaults,
    checking: advisorChecking,
    failed: advisorReadFailed,
    retry: retryAdvisorDefaults,
  } = useScheduledBotPluginDefaults(newChatBots);
  const locator = useMemo(
    (): PipelinePreferenceLocator | undefined =>
      info ? derivePipelinePreferenceLocator(info) : undefined,
    [info],
  );

  const needsResolve = steps.some(
    (entry) =>
      entry.source.kind !== 'selections' ||
      entry.pluginsCollectionId !== undefined,
  );
  const resolveKey = collectionResolutionKey(pipeline, steps, locator);
  const [resolveInput, setResolveInput] = useState({
    key: resolveKey,
    pipeline,
    steps,
    locator,
  });
  const [resolved, setResolved] = useState<{
    readonly input: typeof resolveInput;
    readonly status: 'ready' | 'failed';
    readonly stored: Preferences;
    readonly previewItems: readonly PipelinePluginDefaultPreviewItem[];
  } | null>(null);
  const resolution = resolved?.input === resolveInput ? resolved : null;
  if (
    resolveInput.key !== resolveKey ||
    (resolution?.status === 'failed' && resolveInput.pipeline !== pipeline)
  ) {
    setResolveInput({ key: resolveKey, pipeline, steps, locator });
  }
  useEffect(() => {
    if (!live || !needsResolve || !resolveInput.pipeline || resolution !== null)
      return;
    let isCurrent = true;
    const failed = (): void => {
      if (isCurrent)
        setResolved({
          input: resolveInput,
          status: 'failed',
          stored: {},
          previewItems: [],
        });
    };
    window.pipelines
      .resolvePluginCollections({
        pipeline: resolvablePipeline(resolveInput.pipeline, resolveInput.steps),
        ...(resolveInput.locator
          ? {
              pipelinePreferenceLocator: resolveInput.locator,
              requireReadablePreferences: true,
            }
          : {}),
      })
      .then((result): void => {
        if (!result.success || !result.data) {
          reportClientAppError(
            new Error(result.error ?? 'Plugin collections did not resolve'),
          );
          failed();
          return;
        }
        if (!isCurrent) return;
        setResolved({
          input: resolveInput,
          status: 'ready',
          stored: result.data.effectivePreferences,
          previewItems: result.data.previewItems,
        });
      })
      .catch((error: unknown): void => {
        reportClientAppError(error);
        failed();
      });
    return (): void => {
      isCurrent = false;
    };
  }, [live, needsResolve, resolveInput, resolution]);
  const resolving = needsResolve && resolution === null;
  const storedKnown = locator !== undefined && resolution?.status === 'ready';
  const stored = useMemo(
    (): Preferences => (storedKnown && resolution ? resolution.stored : {}),
    [storedKnown, resolution],
  );
  const previewItems = useMemo(
    () => resolution?.previewItems ?? [],
    [resolution],
  );
  const [draft, setDraft] = useState<Choices>({});
  const editRevision = useRef(0);
  const [writing, setWriting] = useState(false);

  const projects = useProjectsStore((state) => state.projects);
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const projectInventoryStatus = useProjectsStore(
    (state) => state.projectInventoryStatus,
  );
  const unlistedProject =
    live &&
    steps.some(
      ({ target }) =>
        target.newBotChat === undefined &&
        target.projectId !== undefined &&
        !projectsById.has(target.projectId),
    );
  const projectsPending =
    unlistedProject &&
    (projectInventoryStatus === 'unhydrated' ||
      projectInventoryStatus === 'loading');
  const projectsReadFailed =
    unlistedProject && projectInventoryStatus === 'error';
  const inheritsGlobal =
    scheduled &&
    steps.some(
      ({ target }) =>
        target.projectId !== undefined &&
        chatSurfaceUsesGlobalPluginDefaults(target.projectId),
    );
  const global = useGlobalPluginDefaultsStore((state) =>
    inheritsGlobal && state.hydrated ? state.selections : undefined,
  );
  const [failedGlobalRead, setFailedGlobalRead] = useState<
    typeof resolveInput | null
  >(null);
  useEffect(() => {
    if (!inheritsGlobal || global !== undefined) return;
    let current = true;
    void useGlobalPluginDefaultsStore
      .getState()
      .hydrate()
      .then((ok) => {
        if (current && !ok) setFailedGlobalRead(resolveInput);
      });
    return (): void => {
      current = false;
    };
  }, [inheritsGlobal, global, resolveInput]);
  const globalReadFailed =
    inheritsGlobal && global === undefined && failedGlobalRead === resolveInput;

  const chatKeys = JSON.stringify(
    Array.from(
      new Set(
        steps.flatMap((entry) =>
          entry.target.chat ? [chatKey(entry.target.chat)] : [],
        ),
      ),
    ).sort(),
  );
  const [chatsInput, setChatsInput] = useState({ key: chatKeys, steps });
  if (chatsInput.key !== chatKeys) setChatsInput({ key: chatKeys, steps });
  const [chats, setChats] = useState<{
    readonly input: typeof chatsInput;
    readonly failed: boolean;
    readonly tabs: ReadonlyMap<string, ChatTabState>;
  }>();
  const currentChats = chats?.input === chatsInput ? chats : undefined;
  const chatReadFailed = currentChats?.failed === true;
  const chatTabs = currentChats?.tabs;
  useEffect(() => {
    const worktrees = new Map<string, StepSendAsChat>();
    for (const entry of chatsInput.steps)
      if (entry.target.chat)
        worktrees.set(
          `${entry.target.chat.projectId}/${entry.target.chat.worktreeId}`,
          entry.target.chat,
        );
    if (worktrees.size === 0) return;
    let isCurrent = true;
    void Promise.all(
      Array.from(worktrees.values(), (chat) =>
        window.api.chat
          .loadTabs({ projectId: chat.projectId, worktreeId: chat.worktreeId })
          .then(({ tabs }) =>
            tabs.flatMap((tab): [string, ChatTabState][] =>
              (tab.kind ?? 'chat') === 'chat' && !tab.readOnly
                ? [
                    [
                      `${chat.projectId}/${chat.worktreeId}/${tab.id}`,
                      {
                        ...(tab.pluginSelections
                          ? { selections: tab.pluginSelections }
                          : {}),
                        ...(tab.disabledGlobalPluginSelections
                          ? { disabled: tab.disabledGlobalPluginSelections }
                          : {}),
                        ...(tab.inheritedPluginDefaultsVersion !== undefined
                          ? {
                              inheritedPluginDefaultsVersion:
                                tab.inheritedPluginDefaultsVersion,
                            }
                          : {}),
                        terminal: isClaudeTerminalBackedChatTab(tab),
                      },
                    ],
                  ]
                : [],
            ),
          )
          .catch((error: unknown): undefined => {
            reportClientAppError(error);
            return undefined;
          }),
      ),
    ).then((loaded): void => {
      if (isCurrent)
        setChats({
          input: chatsInput,
          failed: loaded.includes(undefined),
          tabs: new Map(loaded.flatMap((tabs) => tabs ?? [])),
        });
    });
    return (): void => {
      isCurrent = false;
    };
  }, [chatsInput]);
  const refusesChoice = useCallback(
    (entry: SendStep): boolean =>
      entry.target.chat !== undefined &&
      chatTabs?.get(chatKey(entry.target.chat))?.terminal === true,
    [chatTabs],
  );

  const preferenceOf = useCallback(
    (collectionId: string): PipelinePluginCollectionPreference | undefined =>
      withChoices(stored[collectionId], draft[collectionId]),
    [draft, stored],
  );

  const entries = useMemo(
    (): SendAsSelections[] =>
      steps.map((entry) => {
        const base = stepSendAsSelections(
          entry.source,
          entry.source.kind === 'collection'
            ? preferenceOf(entry.source.collectionId)
            : undefined,
          previewItems,
        );
        const own = {
          ...base,
          pluginRefs: [
            ...base.pluginRefs,
            ...entry.plugins.installed,
            ...(entry.pluginsCollectionId !== undefined
              ? matchedDefaultPlugins(entry.pluginsCollectionId, previewItems)
              : []),
          ],
        };
        const inherited = entry.target.newBotChat
          ? botDefaults.get(entry.target.newBotChat)
          : inheritedSelections(
              entry.target,
              entry.target.projectId === undefined
                ? undefined
                : projectsById.get(entry.target.projectId),
              chatTabs ?? new Map(),
              global,
            );
        return { own, ...(inherited ? { inherited } : {}) };
      }),
    [
      steps,
      preferenceOf,
      previewItems,
      projectsById,
      global,
      chatTabs,
      botDefaults,
    ],
  );
  const {
    lists: connectorLists,
    ready,
    connections,
    accountsFailed,
    discoveryFailed,
    retryAccounts,
  } = useSendAsConnectorLists(entries, live, {
    canonicalizeLegacyRefs: true,
    requireUsableAccounts: true,
    requireUsableImplicitAccounts: scheduled,
  });
  const retryResolution = useCallback((): void => {
    if (advisorReadFailed) retryAdvisorDefaults();
    if (accountsFailed || discoveryFailed) retryAccounts();
    if (chatReadFailed) setChatsInput({ key: chatKeys, steps });
    if (projectsReadFailed) void useProjectsStore.getState().loadProjects();
    setResolveInput({ key: resolveKey, pipeline, steps, locator });
  }, [
    projectsReadFailed,
    advisorReadFailed,
    retryAdvisorDefaults,
    accountsFailed,
    discoveryFailed,
    retryAccounts,
    chatReadFailed,
    chatKeys,
    resolveKey,
    pipeline,
    steps,
    locator,
  ]);

  const goneLegacyRefs = useMemo((): string[][] => {
    if (!ready) return entries.map(() => []);
    const ids = new Set(connections.map((row) => row.id));
    return entries.map((entry) =>
      (entry.own.mcpServerRefs ?? []).flatMap((ref) => {
        const id = legacyAccountMcpConnectionId(ref.serverId);
        return id !== undefined && !ids.has(id) ? [ref.serverId] : [];
      }),
    );
  }, [entries, connections, ready]);

  const unavailable = useCallback(
    (entry: SendStep): string | undefined => {
      if (writing) return 'Saving the account this step sends as…';
      if (packagePinned && entry.source.kind !== 'collection')
        return PACKAGE_PINNED_STEP_NOTE;
      if (entry.source.kind === 'selections') return undefined;
      if (agentGranted)
        return 'An agent set up this workflow, so its account can’t be changed here. Duplicate it to choose another account.';
      if (!locator)
        return 'Save this workflow first to choose the account this step sends as.';
      if (resolution?.status === 'failed')
        return "This step's plugin choices couldn't be read, so its account can't be changed here.";
      if (!storedKnown) return 'Reading this step’s plugin choices…';
      return undefined;
    },
    [writing, packagePinned, agentGranted, locator, resolution, storedKnown],
  );

  const choose = useCallback(
    (
      entry: SendStep,
      connector: AutomationSendAsConnector,
      configId: string,
    ): void => {
      if (!editor || unavailable(entry) !== undefined) return;
      const ids = new Set(
        connections.flatMap((row) =>
          row.serverKey === connector.serverKey ? [row.id] : [],
        ),
      );
      const chosen = connections.find(
        (row) =>
          row.kind === 'CURATED' &&
          row.serverKey === connector.serverKey &&
          row.configId === configId,
      );
      const choice: SendAsChoice = {
        configId,
        ...(chosen ? { pin: accountMcpPinnedRef(chosen) } : {}),
        accounts: connector.accounts.map((account) => account.configId),
        legacyServerIds: Array.from(
          new Set([
            ...[
              ...(entry.source.kind === 'selections'
                ? (entry.source.selections.mcpServerRefs ?? [])
                : []),
              ...((entry.source.kind === 'collection'
                ? preferenceOf(entry.source.collectionId)?.extraSelections
                    .mcpServerRefs
                : undefined) ?? []),
            ].flatMap((ref) => {
              const id = legacyAccountMcpConnectionId(ref.serverId);
              return !ref.owner &&
                (accountMcpPinnedServerKey(ref.serverId) ===
                  connector.serverKey ||
                  (id !== undefined && ids.has(id)))
                ? [ref.serverId]
                : [];
            }),
          ]),
        ),
      };
      const choose = (collectionId: string, fresh = false): void => {
        editRevision.current += 1;
        setDraft((drafts) => ({
          ...drafts,
          [collectionId]: {
            ...(fresh ? {} : drafts[collectionId]),
            [connector.serverKey]: choice,
          },
        }));
      };
      const { source } = entry;
      if (source.kind === 'collection') {
        choose(source.collectionId);
        return;
      }
      const written =
        editor.pipeline?.jobs[entry.jobId]?.steps[entry.stepIndex];
      if (!editor.pipeline || !written) return;
      if (source.kind === 'selections') {
        editor.updateStep(
          entry.jobId,
          entry.stepIndex,
          withStepPluginSelections(
            written,
            withChoice(source.selections, connector.serverKey, choice),
          ),
        );
        return;
      }
      const given = withStepSendAsCollection(
        editor.pipeline,
        entry.jobId,
        entry.stepIndex,
        [...Object.keys(draft), ...Object.keys(stored)],
      );
      if (!given) return;
      editor.replaceEntirePipeline(given.pipeline);
      choose(given.collectionId, true);
    },
    [editor, preferenceOf, unavailable, connections, draft, stored],
  );

  const step = useCallback(
    (jobId: string, stepIndex: number): WorkflowSendAsStep | undefined => {
      const index = steps.findIndex(
        (entry) => entry.jobId === jobId && entry.stepIndex === stepIndex,
      );
      const found = steps[index];
      if (!found || refusesChoice(found)) return undefined;
      const connectors = connectorLists[index] ?? [];
      const reason = unavailable(found);
      const notes: string[] = reason ? [reason] : [];
      const goneNote =
        (goneLegacyRefs[index]?.length ?? 0) > 0
          ? 'This step names an account that is gone, so its runs stop. Remove it from the step’s plugin choices.'
          : undefined;
      if (goneNote) notes.push(goneNote);
      if (found.source.kind === 'none')
        notes.push(
          'Choosing an account gives this step a plugin collection, so the workflow runs on This computer only.',
        );
      if (found.source.kind === 'collection' && pipeline) {
        const { collectionId } = found.source;
        const name =
          pipeline.plugin_collections?.find(
            (collection) => collection.id === collectionId,
          )?.name ?? collectionId;
        if (pluginCollectionUsers(pipeline, collectionId) > 1)
          notes.push(
            `This choice applies to every step that uses the “${name}” plugin collection.`,
          );
        const overrides = scheduleOverrides?.get(collectionId) ?? [];
        if (overrides.length > 0)
          notes.push(
            overrides.length === 1
              ? `“${overrides[0]}” keeps its own plugin choices for this step, so its runs don't use this choice.`
              : `${overrides.map((name) => `“${name}”`).join(', ')} keep their own plugin choices for this step, so their runs don't use this choice.`,
          );
      }
      return {
        connectors,
        disabled: reason !== undefined,
        notes: connectors.length > 0 ? notes : goneNote ? [goneNote] : [],
        onChange: (serverKey, configId): void => {
          const connector = connectors.find(
            (entry) => entry.serverKey === serverKey,
          );
          if (connector) choose(found, connector, configId);
        },
      };
    },
    [
      steps,
      connectorLists,
      goneLegacyRefs,
      unavailable,
      refusesChoice,
      choose,
      pipeline,
      scheduleOverrides,
    ],
  );

  const resolutionFailed =
    advisorReadFailed ||
    globalReadFailed ||
    accountsFailed ||
    discoveryFailed ||
    chatReadFailed ||
    projectsReadFailed ||
    (needsResolve && resolution?.status === 'failed');
  const needsChoice = useCallback(
    (entry: SendStep, index: number): boolean =>
      !refusesChoice(entry) &&
      (entry.source.kind !== 'collection' ||
        !skipCollections?.has(entry.source.collectionId)) &&
      (connectorLists[index] ?? []).some(
        (connector) => connector.value === null && connector.optional !== true,
      ),
    [refusesChoice, skipCollections, connectorLists],
  );
  const unchosenSteps = useMemo(
    () =>
      ready && !resolutionFailed
        ? steps.filter(
            (entry, index) =>
              unavailable(entry) === undefined && needsChoice(entry, index),
          )
        : [],
    [ready, resolutionFailed, steps, unavailable, needsChoice],
  );
  const pinnedUnchosenSteps = useMemo(
    () =>
      ready && !resolutionFailed
        ? steps.filter(
            (entry, index) =>
              unavailable(entry) === PACKAGE_PINNED_STEP_NOTE &&
              needsChoice(entry, index),
          )
        : [],
    [ready, resolutionFailed, steps, unavailable, needsChoice],
  );
  const checking =
    live &&
    (resolving ||
      projectsPending ||
      (!ready && !accountsFailed && !discoveryFailed) ||
      (inheritsGlobal && global === undefined && !globalReadFailed) ||
      advisorChecking ||
      (chatKeys !== '[]' && currentChats === undefined));

  const save = useCallback(
    async (saved: PipelineInfo | null): Promise<WorkflowSendAsSaveResult> => {
      const used = new Set(
        steps.flatMap((entry) =>
          entry.source.kind === 'collection' ? [entry.source.collectionId] : [],
        ),
      );
      const changed = Object.fromEntries(
        Object.entries(draft).filter(([id]) => used.has(id)),
      );
      const unwritten = (drafts: Choices): Choices =>
        Object.fromEntries(
          Object.entries(drafts).filter(
            ([id, choices]) => used.has(id) && changed[id] !== choices,
          ),
        );
      if (Object.keys(changed).length === 0) {
        setDraft(unwritten);
        return { ok: true, written: false };
      }
      if (!saved || !pipeline) return { ok: false, message: SAVE_FAILED };
      setWriting(true);
      try {
        const pipelinePreferenceLocator =
          derivePipelinePreferenceLocator(saved);
        const read = await window.pipelines.resolvePluginCollections({
          pipeline,
          pipelinePreferenceLocator,
        });
        if (!read.success || !read.data)
          return { ok: false, message: SAVE_FAILED };
        const fresh = read.data.effectivePreferences;
        const next: Preferences = {};
        for (const [id, choices] of Object.entries(changed)) {
          const applied = withChoices(fresh[id], choices);
          if (applied) next[id] = applied;
        }
        const result = await window.pipelines.savePluginCollectionPreferences({
          pipelinePreferenceLocator,
          preferences: { ...fresh, ...next },
          basePreferences: fresh,
        });
        if (!result.success || !result.data || !result.data.ok)
          return {
            ok: false,
            message: pluginChoicesSaveFailureMessage(result, SAVE_FAILED),
          };
        const now = result.data.preferences ?? { ...fresh, ...next };
        setResolved((previous) =>
          previous ? { ...previous, stored: now } : previous,
        );
        setDraft(unwritten);
        return { ok: true, written: true };
      } catch (error: unknown) {
        reportClientAppError(error);
        return { ok: false, message: SAVE_FAILED };
      } finally {
        setWriting(false);
      }
    },
    [draft, pipeline, steps],
  );

  const discard = useCallback((): void => {
    editRevision.current += 1;
    setDraft({});
  }, []);
  const captureDiscardCheck = useCallback((): (() => boolean) => {
    const revision = editRevision.current;
    return (): boolean => editRevision.current === revision;
  }, []);
  const prepareDiscard = useCallback<WorkflowSendAs['prepareDiscard']>(
    async (
      saved,
      savedInfo,
      savedInputs,
      schedules,
      retainedScheduleInputs,
    ) => {
      const { steps: savedSteps } = sendSteps(saved, savedInputs, scheduled);
      const resolveSendAs = savedSteps.some(
        (entry) =>
          entry.source.kind !== 'selections' ||
          entry.pluginsCollectionId !== undefined,
      );
      if (!resolveSendAs && savedInfo.source !== 'user')
        return { apply: (): void => undefined };
      const savedLocator = derivePipelinePreferenceLocator(savedInfo);
      const result = await window.pipelines.resolvePluginCollections({
        pipeline: resolvablePipeline(saved, savedSteps),
        pipelinePreferenceLocator: savedLocator,
        requireReadablePreferences: true,
        expectedSavedWorkflow: {
          content: saved,
          ...(!resolveSendAs ? { resolveSendAs: false } : {}),
          schedules,
          retainedScheduleInputs,
          info: {
            id: savedInfo.id,
            source: savedInfo.source,
            remoteId: savedInfo.remoteId,
            revision: savedInfo.revision,
            readonly: savedInfo.readonly,
            canUpdate: savedInfo.canUpdate,
          },
        },
      });
      if (!result.success || !result.data?.verifiedSavedWorkflow) {
        if (savedInfo.source === 'user')
          void useAutomationsStore.getState().hydrate();
        throw new Error(
          resolveSendAs
            ? "Couldn't reload the saved Send as accounts. Try discarding again."
            : "Couldn't reload the saved workflow or schedule. Try discarding again.",
        );
      }
      if (!resolveSendAs)
        return { verifiedDefinition: true, apply: (): void => undefined };
      const input = {
        key: collectionResolutionKey(saved, savedSteps, savedLocator),
        pipeline: saved,
        steps: savedSteps,
        locator: savedLocator,
      };
      const { effectivePreferences, previewItems } = result.data;
      return {
        verifiedDefinition: true,
        apply: (): void => {
          setResolveInput(input);
          setResolved({
            input,
            status: 'ready',
            stored: effectivePreferences,
            previewItems,
          });
        },
      };
    },
    [scheduled],
  );

  return {
    step,
    unchosenSteps,
    pinnedUnchosenSteps,
    checking,
    resolutionFailed,
    discoveryIncomplete,
    retryResolution,
    dirty: Object.keys(draft).length > 0,
    save,
    discard,
    captureDiscardCheck,
    prepareDiscard,
  };
}
