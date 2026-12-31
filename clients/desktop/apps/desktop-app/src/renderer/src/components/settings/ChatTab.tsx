import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  type JSX,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED,
  listCreditsLaneModels,
} from '@canopy/desktop-shared/lib/default-model-lane';
import {
  ANTIGRAVITY_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  clampThinkingLevelForModel,
  getModelDisplayName,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  getThinkingUiValueForProvider,
  createDefaultTaskModelChoices,
  SAME_AS_DEFAULT_TASK_MODEL,
  modelSupportsThinkingLevel,
  type AgentProviderType,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
  type TaskModelChoices,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  getModelPreferenceThinkingLevels,
  thinkingLevelForChosenModel,
} from '@canopy/desktop-shared/lib/model-thinking-preference';
import { isModelBlocked } from '@canopy/desktop-shared/lib/model-policy';
import { isGatewayRoutableModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  ThinkingLevelControl,
  ThinkingLevelProviderHint,
} from '@canopy/ui-shared';
import {
  creditsModelFallback,
  defaultModelFallback,
  taskRowModelFallback,
  type ModelFallbackNoticeFacts,
} from '@canopy/app-state';
import {
  ErrorState,
  ModelReplacedNotice,
  SettingsSelect,
  type SettingsSelectGroup,
  type SettingsSelectItem,
  type ModelReplacedNoticeScope,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  groupsOffer,
  modelGroup,
  modelGroups,
} from '@/lib/settings-model-groups';
import { useCursorChatAvailable } from '@/hooks/useCursorChatAvailable';
import { useCursorModels } from '@/hooks/useCursorModels';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { useAiCreditsAvailability } from '@/hooks/useAiCreditsAvailability';
import {
  isPersonalGatewayStandingIn,
  nativeSendableModels,
  personalGatewayRouteFor,
} from '@/stores/chat/defaults';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  getRendererModelPolicy,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import { useAntigravityHostSupported } from '@/lib/antigravity-settings';
import { brandText } from '@/lib/brand';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatStore } from '@/stores/chatStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  modelReplacedNoticeFacts,
  refreshModelFallbacks,
  useModelFallbacks,
} from '@/stores/modelFallbacksStore';
import {
  creditsModelRowShown,
  defaultSelection,
  defaultThinkingRowShown,
  selectionIn,
  type DefaultProvider,
} from './default-model-selection';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';
import { SendWhileRunningSettingsRow } from './SendWhileRunningSettingsRow';
import {
  holdsStoredPreferences,
  pageLoadFailure,
  standInRowLoad,
  type UnconfirmedRowLoad,
} from './stored-preference-reads';
import {
  defaultBotModelPatch,
  readDefaultBotModel,
} from './default-bot-model-selection';
import { useDefaultBotModelRow } from './default-bot-model-row';

const FOLLOW = '';

const SOL_LOW_MODEL = 'gpt-6.2-sol';

const ANTIGRAVITY_DEFAULT_ON_HOLD = `Gemini is saved. New chats use a model that supports ${brandText.appName} write approvals.`;

function antigravityGroup(
  connected: boolean,
  saved: ProviderModelSelection | null | undefined,
): SettingsSelectGroup | undefined {
  if (!connected) {
    if (!saved) return undefined;
    return {
      label: 'Antigravity (disconnected)',
      options: [
        {
          value: saved.model,
          label: getModelDisplayName(saved.model),
          disabled: true,
        },
      ],
    };
  }
  const models = nativeSendableModels('antigravity');
  return models.length > 0 ? modelGroup('Antigravity', models) : undefined;
}

function withSavedModel(
  items: SettingsSelectItem[],
  model: string,
  groups: readonly SettingsSelectGroup[],
): SettingsSelectItem[] {
  if (
    model === FOLLOW ||
    model === SAME_AS_DEFAULT_TASK_MODEL ||
    groupsOffer(groups, model)
  ) {
    return items;
  }
  return [
    { value: model, label: `${getModelDisplayName(model)} (unavailable)` },
    ...items,
  ];
}

function creditsModelItems(saved: string): SettingsSelectItem[] {
  const policy = getRendererModelPolicy();
  const routesHydrated = hasHydratedGatewayCatalog();
  const models = listCreditsLaneModels().filter(
    (model) =>
      (!routesHydrated || isGatewayRoutableModel(model)) &&
      !isModelBlocked(model, policy),
  );
  const listed =
    saved !== FOLLOW && !models.includes(saved) ? [saved, ...models] : models;
  return [
    { value: FOLLOW, label: 'Automatic' },
    ...listed.map((model) => ({
      value: model,
      label: getModelDisplayName(model),
    })),
  ];
}

function storedTaskModels(
  prefs: PreferencesData,
): TaskModelChoices | undefined {
  const stored: TaskModelChoices | undefined = prefs.taskModels;
  return stored;
}

function taskModelChoices(prefs: PreferencesData): TaskModelChoices {
  return storedTaskModels(prefs) ?? createDefaultTaskModelChoices();
}

function taskModelKept(
  saved: PreferencesData,
  choice: keyof TaskModelChoices,
  model: string | null,
): boolean {
  const kept = storedTaskModels(saved);
  if (!kept) return false;
  return model === null ? kept[choice] === null : kept[choice] !== null;
}

const MODEL_SAVE_FAILED = "Couldn't save this model.";

const TASK_MODELS_NEED_UPDATE =
  'Paired computer needs an update to change this model.';

function defaultProviderFor(model: string): DefaultProvider | null {
  if (CLAUDE_MODELS.includes(model)) return 'claude';
  if (CODEX_MODELS.includes(model)) return 'codex';
  if (ANTIGRAVITY_MODELS.includes(model)) return 'antigravity';
  if (OLLAMA_MODELS.includes(model)) return 'ollama';
  return null;
}

function storedChatDefaults(prefs: PreferencesData): {
  readonly provider: AgentProviderType;
  readonly byProvider: ModelDefaultsByProvider;
} {
  const byProvider: ModelDefaultsByProvider | undefined =
    prefs.defaultChatModelByProvider;
  return byProvider
    ? { provider: prefs.defaultChatProvider, byProvider }
    : {
        provider: prefs.defaultWorktreeProvider,
        byProvider: prefs.defaultWorktreeModelByProvider,
      };
}

function withProviderEntry(
  byProvider: ModelDefaultsByProvider,
  provider: DefaultProvider,
  selection: ProviderModelSelection,
): ModelDefaultsByProvider {
  return { ...byProvider, [provider]: selection };
}

function defaultModelPatch(
  prefs: PreferencesData,
  provider: DefaultProvider,
  selection: ProviderModelSelection,
): Partial<PreferencesData> {
  return {
    defaultWorktreeProvider: provider,
    defaultWorktreeModelByProvider: withProviderEntry(
      prefs.defaultWorktreeModelByProvider,
      provider,
      selection,
    ),
    defaultChatProvider: provider,
    defaultChatModelByProvider: withProviderEntry(
      storedChatDefaults(prefs).byProvider,
      provider,
      selection,
    ),
  };
}

function defaultThinkingPatch(
  stored: PreferencesData,
  shown: { readonly provider: DefaultProvider; readonly model: string },
  thinkingLevel: ProviderModelSelection['thinkingLevel'],
): Partial<PreferencesData> | null {
  const current = defaultSelection(stored);
  if (
    current.provider !== shown.provider ||
    current.selection.model !== shown.model
  ) {
    return null;
  }
  const code: Partial<PreferencesData> = {
    defaultWorktreeProvider: current.provider,
    defaultWorktreeModelByProvider: withProviderEntry(
      stored.defaultWorktreeModelByProvider,
      current.provider,
      { ...current.selection, thinkingLevel },
    ),
  };
  const chatDefaults = storedChatDefaults(stored);
  const chat = selectionIn(chatDefaults.provider, chatDefaults.byProvider);
  if (
    chat.provider !== current.provider ||
    chat.selection.model !== current.selection.model
  ) {
    return code;
  }
  return {
    ...code,
    defaultChatProvider: chat.provider,
    defaultChatModelByProvider: withProviderEntry(
      chatDefaults.byProvider,
      chat.provider,
      { ...chat.selection, thinkingLevel },
    ),
  };
}

function creditsModelPatch(
  stored: PreferencesData,
  model: string | null,
): Partial<PreferencesData> {
  const withCredits = (
    byProvider: ModelDefaultsByProvider,
  ): ModelDefaultsByProvider => ({
    ...byProvider,
    aiCredits:
      model === null
        ? null
        : {
            model,
            thinkingLevel: byProvider.aiCredits?.thinkingLevel ?? 'high',
          },
  });
  return {
    defaultWorktreeModelByProvider: withCredits(
      stored.defaultWorktreeModelByProvider,
    ),
    defaultChatModelByProvider: withCredits(
      storedChatDefaults(stored).byProvider,
    ),
  };
}

type ModelChange = (stored: PreferencesData) => Partial<PreferencesData> | null;

let modelSaves: Promise<unknown> = Promise.resolve();

function saveModelChange(change: ModelChange): Promise<PreferencesData | null> {
  const saved = modelSaves.then(async () => {
    const stored = await window.api.loadPreferences({ view: 'persisted' });
    if (!holdsStoredPreferences(stored)) return null;
    const patch = change(stored);
    if (patch === null) return stored;
    const reply = await window.api.savePreferences(patch, {
      view: 'persisted',
    });
    return holdsStoredPreferences(reply) ? reply : null;
  });
  modelSaves = Promise.allSettled([saved]);
  return saved;
}

interface TaskModelRowProps {
  readonly label: string;
  readonly description: string;
  readonly testId: string;
  readonly value: string;
  readonly followLabel?: string;
  readonly offerSameAsDefault?: boolean;
  readonly includeOllama: boolean;
  readonly cursorModels?: readonly { id: string; label: string }[];
  readonly disabled?: boolean;
  readonly selectRef?: RefObject<HTMLButtonElement | null>;
  readonly notice?: ReactNode;
  readonly onChange: (model: string | null) => void;
}

function TaskModelRow({
  label,
  description,
  testId,
  value,
  followLabel,
  offerSameAsDefault = false,
  includeOllama,
  cursorModels,
  disabled = false,
  selectRef,
  notice,
  onChange,
}: TaskModelRowProps): JSX.Element {
  const groups = modelGroups({
    includeOllama,
    ...(cursorModels ? { cursorModels } : {}),
  });
  const follow: SettingsSelectItem[] = [
    ...(followLabel ? [{ value: FOLLOW, label: followLabel }] : []),
    ...(offerSameAsDefault
      ? [{ value: SAME_AS_DEFAULT_TASK_MODEL, label: 'Same as default' }]
      : []),
  ];
  const items = withSavedModel([...follow, ...groups], value, groups);
  return (
    <SettingsRow
      label={label}
      description={description}
      dataTestId={testId}
      control={
        <SettingsSelect
          aria-label={label}
          data-testid={`${testId}-select`}
          options={items}
          value={value}
          disabled={disabled}
          {...(selectRef ? { ref: selectRef } : {})}
          onValueChange={(next): void =>
            onChange(next === FOLLOW ? null : next)
          }
        />
      }
    >
      {notice}
    </SettingsRow>
  );
}

function openRowPicker(ref: RefObject<HTMLButtonElement | null>): void {
  ref.current?.focus();
  ref.current?.click();
}

function RowModelNotice({
  facts,
  scope,
  pickerRef,
  testId,
}: {
  readonly facts: ModelFallbackNoticeFacts | null;
  readonly scope: ModelReplacedNoticeScope;
  readonly pickerRef: RefObject<HTMLButtonElement | null>;
  readonly testId: string;
}): JSX.Element | null {
  if (facts === null) return null;
  return (
    <ModelReplacedNotice
      {...modelReplacedNoticeFacts(facts)}
      scope={scope}
      onChooseModel={(): void => openRowPicker(pickerRef)}
      testId={testId}
    />
  );
}

export function ChatTab(): JSX.Element {
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [loadFailure, setLoadFailure] = useState<UnconfirmedRowLoad | null>(
    null,
  );
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  const unsavedChanges = useRef(0);
  const latestRefresh = useRef(0);
  const loadModelDefaults = useChatStore((state) => state.loadModelDefaults);
  const availability = useProviderAvailability();
  const credits = useAiCreditsAvailability();
  const offersAntigravity = useAntigravityHostSupported(true);
  useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const cursorAvailable = useCursorChatAvailable(true);
  const { models: cursorModels } = useCursorModels(cursorAvailable, true);
  const fallbacks = useModelFallbacks();
  const defaultPickerRef = useRef<HTMLButtonElement>(null);
  const creditsPickerRef = useRef<HTMLButtonElement>(null);
  const smallTasksPickerRef = useRef<HTMLButtonElement>(null);
  const codeReviewPickerRef = useRef<HTMLButtonElement>(null);
  const gitWritingPickerRef = useRef<HTMLButtonElement>(null);
  const orchestratorPickerRef = useRef<HTMLButtonElement>(null);
  const defaultBotPickerRef = useRef<HTMLButtonElement>(null);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const defaultBotRow = useDefaultBotModelRow(
    prefs && botsEnabled ? readDefaultBotModel(prefs) : undefined,
  );
  const workflowMonitorPickerRef = useRef<HTMLButtonElement>(null);

  const load = useCallback((): void => {
    setLoadFailure(null);
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((stored) => {
        if (holdsStoredPreferences(stored)) setPrefs(stored);
        else setLoadFailure(standInRowLoad(stored));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setLoadFailure({});
      });
  }, []);

  useEffect(load, [load]);

  const refresh = useCallback((): void => {
    latestRefresh.current += 1;
    const read = latestRefresh.current;
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((stored) => {
        if (
          read === latestRefresh.current &&
          unsavedChanges.current === 0 &&
          holdsStoredPreferences(stored)
        ) {
          setPrefs(stored);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  }, []);

  useEffect(() => window.api.onPreferencesSynced(refresh), [refresh]);

  function settleSave(shown: PreferencesData): void {
    unsavedChanges.current -= 1;
    if (unsavedChanges.current > 0) return;
    setPrefs(shown);
    refresh();
  }

  function save(
    change: ModelChange,
    kept?: (saved: PreferencesData) => boolean,
  ): void {
    if (!prefs) return;
    const previous = prefs;
    setPrefs({ ...prefs, ...(change(prefs) ?? {}) });
    setSaveError(null);
    unsavedChanges.current += 1;
    void saveModelChange(change).then(
      (saved) => {
        if (saved === null) {
          settleSave(previous);
          setSaveError({ error: MODEL_SAVE_FAILED });
          return;
        }
        settleSave(saved);
        if (kept && !kept(saved)) {
          setSaveError({ error: MODEL_SAVE_FAILED });
          return;
        }
        void loadModelDefaults().catch((error: unknown) => {
          reportClientAppError(error);
        });
        void refreshModelFallbacks();
        void window.api
          .loadPreferences()
          .then((runtime) => {
            if (holdsStoredPreferences(runtime)) {
              useAppAdvisorStore.getState().applyPreferences(runtime);
            }
          })
          .catch((error: unknown) => {
            reportClientAppError(error);
          });
      },
      (error: unknown) => {
        settleSave(previous);
        const appError = toAppError(resolveClientAppError(error));
        if (appError) {
          setSaveError(inlineFailure(appError, MODEL_SAVE_FAILED));
        }
      },
    );
  }

  function saveTaskModel(
    choice: keyof TaskModelChoices,
    model: string | null,
  ): void {
    save(
      (stored) => ({
        taskModels: { ...taskModelChoices(stored), [choice]: model },
      }),
      (saved) => taskModelKept(saved, choice, model),
    );
  }

  const composerSection = (
    <SettingsSection title="Composer">
      <SettingsGroup>
        <SendWhileRunningSettingsRow />
      </SettingsGroup>
    </SettingsSection>
  );

  if (loadFailure && !prefs) {
    return (
      <SettingsPage title="Models" dataTestId="settings-tab-chat">
        <ErrorState
          {...pageLoadFailure(
            loadFailure,
            "Couldn't load model settings.",
            load,
          )}
          testId="settings-models-load-error"
        />
        {composerSection}
      </SettingsPage>
    );
  }

  if (!prefs) {
    return (
      <SettingsPage title="Models">
        <SettingsLoading rows={3} />
      </SettingsPage>
    );
  }

  const { provider, selection } = defaultSelection(prefs);
  const gatewayRoutes = (entry: 'claude' | 'codex'): boolean => {
    const model = prefs.defaultWorktreeModelByProvider[entry]?.model;
    return model !== undefined && personalGatewayRouteFor(model) !== undefined;
  };
  const signedOut = new Set<'claude' | 'codex'>(
    (['claude', 'codex'] as const).filter(
      (entry) =>
        !availability[entry].loading &&
        !availability[entry].nativeAuth &&
        !gatewayRoutes(entry),
    ),
  );
  const creditsLane = isPersonalGatewayStandingIn()
    ? {
        label: 'Model on your AI gateway',
        description: 'New chats that run on your AI gateway use this model.',
      }
    : {
        label: 'Model on credits',
        description: 'New chats that run on credits use this model.',
      };
  const antigravity = offersAntigravity
    ? antigravityGroup(
        availability.antigravity.nativeAuth,
        prefs.defaultWorktreeModelByProvider.antigravity,
      )
    : undefined;
  const defaultGroups = modelGroups({
    includeOllama: true,
    signedOut,
    ...(antigravity ? { antigravity } : {}),
  });
  const defaultItems = withSavedModel(
    defaultGroups,
    selection.model,
    defaultGroups,
  );
  const antigravityDefault = provider === 'antigravity';
  const exposeSolLow =
    selection.model === SOL_LOW_MODEL &&
    modelSupportsThinkingLevel(selection.model, 'low', provider, false);
  const thinkingLevels = getModelPreferenceThinkingLevels(selection.model);
  const thinkingProvider = getProviderForModel(selection.model) ?? provider;
  const taskModels = taskModelChoices(prefs);
  const taskModelsUnstored = storedTaskModels(prefs) === undefined;
  const taskRowDescription = (description: string): string =>
    taskModelsUnstored ? TASK_MODELS_NEED_UPDATE : description;
  const smallTasksAreLocal =
    taskModels.smallTasks !== null &&
    OLLAMA_MODELS.includes(taskModels.smallTasks);
  const codeReviewFollowsLocalDefault =
    taskModels.codeReview === SAME_AS_DEFAULT_TASK_MODEL &&
    defaultSelection(prefs).provider === 'ollama';
  const defaultIsGemini = defaultSelection(prefs).provider === 'antigravity';
  const perTaskDescription = (
    choice: string | null,
    description: string,
  ): string =>
    taskRowDescription(
      defaultIsGemini && choice === SAME_AS_DEFAULT_TASK_MODEL
        ? `${description} Uses its automatic model while the default is a Gemini one.`
        : description,
    );
  const botSelection = defaultBotRow?.shown ?? readDefaultBotModel(prefs);
  const botProvider =
    getProviderForModel(botSelection.model) ?? prefs.defaultBotProvider;
  const botGroups = modelGroups({
    includeOllama: true,
    cursorModels: cursorAvailable ? cursorModels : [],
  });
  const botItems = withSavedModel(botGroups, botSelection.model, botGroups);
  const botThinkingLevels = getModelPreferenceThinkingLevels(
    botSelection.model,
  );
  const botExposesSolLow =
    botSelection.model === SOL_LOW_MODEL &&
    botProvider !== undefined &&
    modelSupportsThinkingLevel(botSelection.model, 'low', botProvider, false);
  const creditsSelection = prefs.defaultWorktreeModelByProvider.aiCredits;
  const creditsModel = creditsSelection?.model ?? FOLLOW;
  const creditsItems = creditsModelItems(creditsModel);

  return (
    <SettingsPage title="Models" dataTestId="settings-tab-chat">
      <DesktopErrorBanner
        errorSource="settings-models-save-error"
        className=""
        error={saveError?.error}
        {...(saveError?.details === undefined
          ? {}
          : { details: saveError.details })}
        testId="settings-models-save-error"
      />
      <SettingsSection title="Default">
        <SettingsGroup>
          <SettingsRow
            label="Default model"
            description={
              antigravityDefault && !ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED
                ? ANTIGRAVITY_DEFAULT_ON_HOLD
                : 'New chats start with this model.'
            }
            dataTestId="settings-models-default-model"
            control={
              <SettingsSelect
                aria-label="Default model"
                data-testid="settings-models-default-model-select"
                ref={defaultPickerRef}
                options={defaultItems}
                value={selection.model}
                onValueChange={(model): void => {
                  const next = defaultProviderFor(model);
                  if (!next) return;
                  save(
                    (stored) =>
                      defaultModelPatch(stored, next, {
                        model,
                        thinkingLevel: thinkingLevelForChosenModel(
                          model,
                          defaultSelection(stored).selection.thinkingLevel,
                        ),
                      }),
                    next === 'antigravity'
                      ? (saved): boolean =>
                          defaultSelection(saved).provider === 'antigravity'
                      : undefined,
                  );
                }}
              />
            }
          >
            <RowModelNotice
              facts={defaultModelFallback(
                fallbacks,
                prefs.defaultWorktreeProvider,
              )}
              scope="defaultModel"
              pickerRef={defaultPickerRef}
              testId="settings-models-default-model-replaced"
            />
          </SettingsRow>
          {defaultThinkingRowShown(prefs) ? (
            <SettingsRow
              label="Thinking"
              dataTestId="settings-models-default-thinking"
              control={
                <div className="w-36">
                  <ThinkingLevelProviderHint providerHint={thinkingProvider}>
                    <ThinkingLevelControl
                      value={
                        antigravityDefault
                          ? clampThinkingLevelForModel(
                              selection.thinkingLevel,
                              selection.model,
                              provider,
                            )
                          : exposeSolLow && selection.thinkingLevel === 'low'
                            ? 'low'
                            : getThinkingUiValueForProvider(
                                selection.thinkingLevel,
                                'high',
                                thinkingProvider,
                                selection.model,
                              )
                      }
                      supportedLevels={thinkingLevels}
                      includeLow={exposeSolLow || antigravityDefault}
                      onChange={(next: ThinkingLevel | undefined): void => {
                        if (next === undefined || next === 'persistent') return;
                        const shown = { provider, model: selection.model };
                        save((stored) =>
                          defaultThinkingPatch(stored, shown, next),
                        );
                      }}
                      variant="select"
                      selectFill
                      testId="settings-models-default-thinking-select"
                    />
                  </ThinkingLevelProviderHint>
                </div>
              }
            />
          ) : null}
          {creditsModelRowShown(prefs, credits.eligible) ? (
            <SettingsRow
              label={creditsLane.label}
              description={creditsLane.description}
              dataTestId="settings-models-credits-model"
              control={
                <SettingsSelect
                  aria-label={creditsLane.label}
                  data-testid="settings-models-credits-model-select"
                  ref={creditsPickerRef}
                  options={creditsItems}
                  value={creditsModel}
                  onValueChange={(model): void => {
                    save((stored) =>
                      creditsModelPatch(
                        stored,
                        model === FOLLOW ? null : model,
                      ),
                    );
                  }}
                />
              }
            >
              <RowModelNotice
                facts={creditsModelFallback(fallbacks)}
                scope="aiCredits"
                pickerRef={creditsPickerRef}
                testId="settings-models-credits-model-replaced"
              />
            </SettingsRow>
          ) : null}
          <TaskModelRow
            label="Small tasks model"
            description={taskRowDescription(
              smallTasksAreLocal
                ? 'Chat titles, summaries and other short jobs. Schedules and If Commands still use a hosted model.'
                : 'Chat titles, summaries, schedules and other short jobs.',
            )}
            disabled={taskModelsUnstored}
            testId="settings-models-small-tasks"
            selectRef={smallTasksPickerRef}
            notice={
              <RowModelNotice
                facts={taskRowModelFallback(fallbacks, 'smallTasks')}
                scope="smallTasks"
                pickerRef={smallTasksPickerRef}
                testId="settings-models-small-tasks-replaced"
              />
            }
            value={taskModels.smallTasks ?? FOLLOW}
            followLabel="Automatic"
            includeOllama
            onChange={(model): void => saveTaskModel('smallTasks', model)}
          />
        </SettingsGroup>
      </SettingsSection>

      {composerSection}

      {botsEnabled ? (
        <SettingsSection title="Bots">
          <SettingsGroup>
            <SettingsRow
              label="Default Bot model"
              description="New Bot chats start with this model."
              dataTestId="settings-models-default-bot-model"
              control={
                <SettingsSelect
                  ref={defaultBotPickerRef}
                  aria-label="Default Bot model"
                  data-testid="settings-models-default-bot-model-select"
                  options={botItems}
                  value={botSelection.model}
                  onValueChange={(model): void => {
                    save(
                      (stored) =>
                        defaultBotModelPatch(stored, {
                          model,
                          thinkingLevel: thinkingLevelForChosenModel(
                            model,
                            readDefaultBotModel(stored).thinkingLevel,
                          ),
                        }),
                      (saved) => saved.defaultBotModelByProvider !== undefined,
                    );
                  }}
                />
              }
            >
              <RowModelNotice
                facts={defaultBotRow?.notice ?? null}
                scope="defaultBot"
                pickerRef={defaultBotPickerRef}
                testId="settings-models-default-bot-model-replaced"
              />
            </SettingsRow>
            {botThinkingLevels.length > 0 ? (
              <SettingsRow
                label="Thinking"
                dataTestId="settings-models-default-bot-thinking"
                control={
                  <div className="w-36">
                    <ThinkingLevelProviderHint providerHint={botProvider}>
                      <ThinkingLevelControl
                        value={
                          botExposesSolLow &&
                          botSelection.thinkingLevel === 'low'
                            ? 'low'
                            : getThinkingUiValueForProvider(
                                botSelection.thinkingLevel,
                                'high',
                                botProvider ?? 'claude',
                                botSelection.model,
                              )
                        }
                        supportedLevels={botThinkingLevels}
                        includeLow={botExposesSolLow}
                        onChange={(next: ThinkingLevel | undefined): void => {
                          if (next === undefined || next === 'persistent')
                            return;
                          const configuredModel =
                            defaultBotRow?.configuredModel ??
                            botSelection.model;
                          save(
                            (stored) =>
                              readDefaultBotModel(stored).model ===
                              configuredModel
                                ? defaultBotModelPatch(stored, {
                                    model: configuredModel,
                                    thinkingLevel: next,
                                  })
                                : null,
                            (saved) =>
                              saved.defaultBotModelByProvider !== undefined,
                          );
                        }}
                        variant="select"
                        selectFill
                        testId="settings-models-default-bot-thinking-select"
                      />
                    </ThinkingLevelProviderHint>
                  </div>
                }
              />
            ) : null}
          </SettingsGroup>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Per-task models">
        <SettingsGroup>
          <TaskModelRow
            label="Code review"
            description={perTaskDescription(
              taskModels.codeReview,
              codeReviewFollowsLocalDefault
                ? 'Review annotations and diagrams. Uses a hosted model while the default is a local one.'
                : 'Review annotations and diagrams.',
            )}
            disabled={taskModelsUnstored}
            testId="settings-models-code-review"
            selectRef={codeReviewPickerRef}
            notice={
              <RowModelNotice
                facts={taskRowModelFallback(fallbacks, 'codeReview')}
                scope="codeReview"
                pickerRef={codeReviewPickerRef}
                testId="settings-models-code-review-replaced"
              />
            }
            value={taskModels.codeReview ?? FOLLOW}
            followLabel="Automatic"
            offerSameAsDefault
            includeOllama={false}
            onChange={(model): void => saveTaskModel('codeReview', model)}
          />
          <TaskModelRow
            label="Git writing"
            description={perTaskDescription(
              taskModels.gitWriting,
              'Branch names, commit messages and pull request text.',
            )}
            disabled={taskModelsUnstored}
            testId="settings-models-git-writing"
            selectRef={gitWritingPickerRef}
            notice={
              <RowModelNotice
                facts={taskRowModelFallback(fallbacks, 'gitWriting')}
                scope="gitWriting"
                pickerRef={gitWritingPickerRef}
                testId="settings-models-git-writing-replaced"
              />
            }
            value={taskModels.gitWriting ?? FOLLOW}
            followLabel="Automatic"
            offerSameAsDefault
            includeOllama
            onChange={(model): void => saveTaskModel('gitWriting', model)}
          />
          <TaskModelRow
            label="Memory"
            description={perTaskDescription(
              taskModels.memory,
              'Consolidating and rebuilding memories.',
            )}
            disabled={taskModelsUnstored}
            testId="settings-models-memory"
            value={taskModels.memory ?? FOLLOW}
            followLabel="Automatic"
            offerSameAsDefault
            includeOllama
            onChange={(model): void => saveTaskModel('memory', model)}
          />
          {botsEnabled ? null : (
            <TaskModelRow
              label={ORCHESTRATOR_LABEL}
              description={perTaskDescription(
                taskModels.orchestrator,
                `New ${ORCHESTRATOR_LABEL} chats.`,
              )}
              disabled={taskModelsUnstored}
              testId="settings-models-orchestrator"
              selectRef={orchestratorPickerRef}
              notice={
                <RowModelNotice
                  facts={taskRowModelFallback(fallbacks, 'orchestrator')}
                  scope="orchestrator"
                  pickerRef={orchestratorPickerRef}
                  testId="settings-models-orchestrator-replaced"
                />
              }
              value={taskModels.orchestrator ?? FOLLOW}
              followLabel="Automatic"
              offerSameAsDefault
              includeOllama
              cursorModels={cursorAvailable ? cursorModels : []}
              onChange={(model): void => saveTaskModel('orchestrator', model)}
            />
          )}
          <TaskModelRow
            label="Workflow monitor"
            description="Health, time left and recommendations for running workflows."
            testId="settings-models-workflow-monitor"
            selectRef={workflowMonitorPickerRef}
            notice={
              <RowModelNotice
                facts={taskRowModelFallback(fallbacks, 'workflowMonitor')}
                scope="workflowMonitor"
                pickerRef={workflowMonitorPickerRef}
                testId="settings-models-workflow-monitor-replaced"
              />
            }
            value={prefs.pipelineAdvisorModel}
            includeOllama={false}
            onChange={(model): void => {
              if (model === null) return;
              save(() => ({ pipelineAdvisorModel: model }));
            }}
          />
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}
