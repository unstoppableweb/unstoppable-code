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
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { isModelBlocked } from '@canopy/desktop-shared/lib/model-policy';
import { isGatewayRoutableModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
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
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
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
import { DesktopModelRoutingSection } from './hosted/DesktopModelRoutingSection';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';
import {
  defaultBotModelPatch,
  readDefaultBotModel,
} from './default-bot-model-selection';
import { useDefaultBotModelNotice } from './default-bot-model-notice';

/**
 * Settings, Models (2026-11-23): the one default model new chats start with
 * and its thinking, one model for small jobs, and the four tasks where the
 * model changes the result or the cost. The choices are stored in
 * `defaultWorktree*` (the cowork default follows it) and `taskModels`; main
 * projects them onto every per-task model key, so each reader follows this
 * tab (`packages/core-runtime/src/node/preferences/domain/task-model-choices.ts`).
 */

// The page's dropdowns all take the Settings column's own width (144px), as
// on every other Settings page: neighbouring dropdowns share one width,
// whatever is chosen in each, and it is no wider than the names need
// (Daniil, 2026-11-26). Measured: every choice fits but the longest model
// name ("GPT 5.3-Codex-Spark"), which ends in an ellipsis in the closed box
// and shows whole in the open list.

/** The value of "Automatic": the job's own built-in model and thinking. */
const FOLLOW = '';

/** The only model whose default offers Low (CAN-4646). */
const SOL_LOW_MODEL = 'gpt-6.2-sol';

// In place of the Default model row's description while the default is an
// Antigravity model and the pinned Antigravity runtime has not qualified for
// the app's write approvals: the choice is stored, and new chats start on the
// next default that can run (Claude's saved model, then Codex's, then
// credits).
const ANTIGRAVITY_DEFAULT_ON_HOLD = `Gemini is saved. New chats use a model that supports ${brandText.appName} write approvals.`;

interface ModelOptionsInput {
  readonly includeOllama: boolean;
  /** Cursor models, for Orchestrator only: its runs execute on Cursor. */
  readonly cursorModels?: readonly { id: string; label: string }[];
  /** Names a provider group the person is not signed in to. */
  readonly signedOut?: ReadonlySet<'claude' | 'codex'>;
  /** For the default model only: no task runs on an Antigravity model. */
  readonly antigravity?: SettingsSelectGroup;
}

function modelGroup(
  label: string,
  models: readonly string[],
): SettingsSelectGroup {
  return {
    label,
    options: models.map((model) => ({
      value: model,
      label: getModelDisplayName(model),
    })),
  };
}

/**
 * The default model's Antigravity group: the Gemini models the connected
 * Google account offers. While the account is disconnected there is no model
 * to choose, so the group holds only the saved one, turned off.
 */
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

/** The models a row offers, grouped by provider. */
function modelGroups({
  includeOllama,
  cursorModels = [],
  signedOut,
  antigravity,
}: ModelOptionsInput): SettingsSelectGroup[] {
  const groups = [
    modelGroup(
      signedOut?.has('claude') ? 'Claude (not signed in)' : 'Claude',
      CLAUDE_MODELS,
    ),
    modelGroup(
      signedOut?.has('codex') ? 'Codex (not signed in)' : 'Codex',
      CODEX_MODELS,
    ),
  ];
  if (antigravity) groups.push(antigravity);
  if (includeOllama && isOllamaSupportedOnPlatform() && OLLAMA_MODELS.length) {
    groups.push(modelGroup('Ollama', OLLAMA_MODELS));
  }
  if (cursorModels.length > 0) {
    groups.push({
      label: 'Cursor',
      options: cursorModels.map((entry) => ({
        value: entry.id,
        label: entry.label,
      })),
    });
  }
  return groups;
}

/** A saved model no group offers any more still shows, as unavailable. */
function withSavedModel(
  items: SettingsSelectItem[],
  model: string,
  groups: readonly SettingsSelectGroup[],
): SettingsSelectItem[] {
  if (
    model === FOLLOW ||
    model === SAME_AS_DEFAULT_TASK_MODEL ||
    groups.some((group) => group.options.some((o) => o.value === model))
  ) {
    return items;
  }
  return [
    { value: model, label: `${getModelDisplayName(model)} (unavailable)` },
    ...items,
  ];
}

/**
 * The models a chat can run on credits: gateway routability (skipped while
 * the route catalog is cold, which cannot say a route is missing) and the
 * organization's model policy, plus "Automatic" (the catalog's current
 * default). A saved model stays listed even once its route is gone.
 */
function creditsModelItems(saved: string): SettingsSelectItem[] {
  const policy = getRendererModelPolicy();
  const routesHydrated = hasHydratedGatewayCatalog();
  // The shared credits lane: API-only entries, then hosted-routable Claude
  // and Codex models, so every model the picker tags AI Credits is offered
  // here (CAN-7996). While cold it is the API-only list alone.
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

/**
 * The stored choices, or undefined when the document has none. The type says
 * they are always there, and a host on this release always sends them, on a
 * new profile too (`normalizePreferences` fills in the defaults). A paired
 * computer on a release from before this tab sends a document without the
 * field, as does a dev build whose main has not restarted since.
 */
function storedTaskModels(
  prefs: PreferencesData,
): TaskModelChoices | undefined {
  const stored: TaskModelChoices | undefined = prefs.taskModels;
  return stored;
}

/** The choices the rows show: a document without them reads as every default. */
function taskModelChoices(prefs: PreferencesData): TaskModelChoices {
  return storedTaskModels(prefs) ?? createDefaultTaskModelChoices();
}

/**
 * Whether a save's answer holds the row's choice. A host that does not know
 * `taskModels` drops it and still answers with success. Main may store a
 * model under its current id, so a chosen model only has to come back as a
 * model, and Automatic as Automatic.
 */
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

// Each task model row says this in place of its description, with its
// dropdown off, while the loaded preferences hold no `taskModels`: this
// window controls a paired computer on a release from before those choices,
// which would answer a save with success and store nothing. Worded like the
// chat banner for a paired computer on an older release.
const TASK_MODELS_NEED_UPDATE =
  'Paired computer needs an update to change this model.';

function defaultProviderFor(model: string): DefaultProvider | null {
  if (CLAUDE_MODELS.includes(model)) return 'claude';
  if (CODEX_MODELS.includes(model)) return 'codex';
  if (ANTIGRAVITY_MODELS.includes(model)) return 'antigravity';
  if (OLLAMA_MODELS.includes(model)) return 'ollama';
  return null;
}

/**
 * The stored Cowork (chat) default fields. A host on this build keeps one
 * default and answers with chat fields equal to the code ones. A paired
 * computer on a release from before the one default stores the two apart,
 * each with its own saved models, so a save writes each map from itself:
 * copying the code map over the chat one would erase a model saved only there
 * (a local Cowork default, which that host would then replace with a hosted
 * one). A document without a chat map reads as following the code default.
 */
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

/** `byProvider` with one provider's entry replaced and the rest as they are. */
function withProviderEntry(
  byProvider: ModelDefaultsByProvider,
  provider: DefaultProvider,
  selection: ProviderModelSelection,
): ModelDefaultsByProvider {
  return { ...byProvider, [provider]: selection };
}

/**
 * The patch that makes `selection` the one default for new chats: the code
 * default and the Cowork default (main projects the second from the first;
 * writing both keeps an older reader of either in step). Each map keeps its
 * own other entries.
 */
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

/**
 * The patch that sets the thinking level of the stored default, or null when
 * that default is no longer the model the Thinking row showed. The level was
 * chosen for the model shown, from the levels that model offers. Once another
 * window has changed the default, writing the shown provider and model back
 * would undo that change (and return a task on "Same as default" from a local
 * model to a hosted one), and the stored model may not offer the level. So the
 * edit is dropped and the row shows the stored default.
 *
 * The level also goes to the Cowork default while that is the same model, as
 * it always is on a host that keeps one default. A paired computer that
 * stores another Cowork default keeps it untouched: the patch then names no
 * chat field.
 */
function defaultThinkingPatch(
  stored: PreferencesData,
  shown: { readonly provider: DefaultProvider; readonly model: string },
  thinkingLevel: ThinkingLevel,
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

/**
 * The patch that sets the model chats run on credits (null for Automatic) in
 * the code and the Cowork map, each from its own stored entries and with its
 * own saved thinking level. No default provider is written.
 */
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

/**
 * The patch for one row's change, made from the preferences it is given: only
 * what the person changed, never another value this window showed. Null when
 * there is nothing to save.
 */
type ModelChange = (stored: PreferencesData) => Partial<PreferencesData> | null;

let modelSaves: Promise<unknown> = Promise.resolve();

/**
 * Saves `change` over the stored preferences, read again just before. A save
 * replaces the whole provider map and repeats every task model, and this
 * window's copy can predate a save from another window, so writing that copy
 * back would undo the other save. Changes run one at a time, so two quick
 * ones never start from the same stored copy. The read and the save are still
 * two calls: only a merge in main would also cover another window's save
 * landing between them.
 *
 * Resolves with null, having stored nothing it can confirm, when main answers
 * the read or the save with stand-ins (`holdsStoredPreferences`): a patch
 * made from stand-ins would replace the stored map and task models with
 * defaults.
 */
function saveModelChange(change: ModelChange): Promise<PreferencesData | null> {
  const saved = modelSaves.then(async () => {
    const stored = await window.api.loadPreferences({ view: 'persisted' });
    if (!holdsStoredPreferences(stored)) return null;
    const patch = change(stored);
    // Nothing to save: the answer is what is stored, which the rows then show.
    if (patch === null) return stored;
    const reply = await window.api.savePreferences(patch, {
      view: 'persisted',
    });
    return holdsStoredPreferences(reply) ? reply : null;
  });
  // A failed save reaches its caller through `saved`; the next one still runs.
  modelSaves = Promise.allSettled([saved]);
  return saved;
}

interface TaskModelRowProps {
  readonly label: string;
  readonly description: string;
  readonly testId: string;
  /** The chosen model, `FOLLOW` or `SAME_AS_DEFAULT_TASK_MODEL`. */
  readonly value: string;
  /** The label of `FOLLOW`: "Automatic", the job's built-in model. */
  readonly followLabel?: string;
  /** Offer "Same as default" (the default model) after Automatic. */
  readonly offerSameAsDefault?: boolean;
  readonly includeOllama: boolean;
  readonly cursorModels?: readonly { id: string; label: string }[];
  /** The host cannot store this row's choice; `description` says why. */
  readonly disabled?: boolean;
  /** The dropdown, which a warning's Choose a model opens. */
  readonly selectRef?: RefObject<HTMLButtonElement | null>;
  /** The row's replaced-model warning (`RowModelNotice`), under its label. */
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

/** Opens a row's dropdown, as a press on it would. */
function openRowPicker(ref: RefObject<HTMLButtonElement | null>): void {
  ref.current?.focus();
  ref.current?.click();
}

/**
 * The warning a row's replaced saved model gets (CAN-8111), inside that row
 * under its label, so it shows only where the row does.
 */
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
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  const unsavedChanges = useRef(0);
  const latestRefresh = useRef(0);
  const loadModelDefaults = useChatStore((state) => state.loadModelDefaults);
  const availability = useProviderAvailability();
  const credits = useAiCreditsAvailability();
  const antigravityEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarness.key),
  );
  const offersAntigravity = useAntigravityHostSupported(antigravityEnabled);
  // The gateway route below reads module-level catalog and lane facts React
  // can't see; these versions re-render the rows when they settle.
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
  // With Labs › Bots on, the Default Bot model replaces the Orchestrator row
  // (BOTS-26, decision N1): every Bot chat, the Orchestrator's included,
  // starts on it. Off, the page is as before.
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const defaultBotNotice = useDefaultBotModelNotice(
    prefs && botsEnabled ? readDefaultBotModel(prefs).model : undefined,
  );
  const workflowMonitorPickerRef = useRef<HTMLButtonElement>(null);

  const load = useCallback((): void => {
    setLoadFailed(false);
    void window.api
      .loadPreferences({ view: 'persisted' })
      .then((stored) => {
        // Stand-ins are no answer: the rows would show defaults as the
        // person's choices. The page says the load failed, unless it already
        // holds stored values (it is being shown again), which it keeps.
        if (holdsStoredPreferences(stored)) setPrefs(stored);
        else setLoadFailed(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setLoadFailed(true);
      });
  }, []);

  useEffect(load, [load]);

  // Shows what is stored, unless a change made here is still being saved or a
  // newer read has started.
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

  // Another window, the Orchestrator settings dialog or an Orchestrator
  // action can change these choices while the tab is open. The broadcast
  // carries the runtime values, where a model that cannot run now (an Ollama
  // model while Ollama is stopped) is replaced; the tab shows and saves the
  // stored ones, so it reads them again instead of copying the broadcast.
  useEffect(() => window.api.onPreferencesSynced(refresh), [refresh]);

  // Once the last save in flight ends, `shown` replaces the changes shown
  // ahead of it, then the stored values replace that: a change synced while a
  // save was in flight was not shown.
  function settleSave(shown: PreferencesData): void {
    unsavedChanges.current -= 1;
    if (unsavedChanges.current > 0) return;
    setPrefs(shown);
    refresh();
  }

  // `kept` says whether the host's answer holds the change, for a change the
  // host can answer with success without storing.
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
          // The stored preferences could not be read, or the save was not
          // confirmed: the row goes back and says so.
          settleSave(previous);
          setSaveError({ error: MODEL_SAVE_FAILED });
          return;
        }
        settleSave(saved);
        if (kept && !kept(saved)) {
          // Nothing was stored: the row is back on what the host holds, so
          // say the save failed instead of reverting it in silence.
          setSaveError({ error: MODEL_SAVE_FAILED });
          return;
        }
        void loadModelDefaults().catch((error: unknown) => {
          reportClientAppError(error);
        });
        void refreshModelFallbacks();
        // The Orchestrator dialog reads the effective (runtime) values.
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

  if (loadFailed && !prefs) {
    return (
      <SettingsPage title="Models" dataTestId="settings-tab-chat">
        <ErrorState
          message="Couldn't load model settings."
          onRetry={load}
          testId="settings-models-load-error"
        />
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
  // The user's own AI gateway, standing in for AI Credits, runs a provider's
  // model under its own id: a signed-out Claude or Codex default then still
  // works, so its group is not marked as signed out.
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
  // The lane record can't tell credits from the gateway standing in for
  // them; today's state can.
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
  // An Antigravity model's levels are shown as saved, Low included: the
  // shared levels below show Low as Medium.
  const antigravityDefault = provider === 'antigravity';
  const exposeSolLow =
    selection.model === SOL_LOW_MODEL &&
    modelSupportsThinkingLevel(selection.model, 'low', provider, false);
  const thinkingLevels = getModelPreferenceThinkingLevels(selection.model);
  const thinkingProvider = getProviderForModel(selection.model) ?? provider;
  const taskModels = taskModelChoices(prefs);
  // A host that does not know these choices would drop a save of one, so the
  // rows are off and say why. Only a loaded document without the field counts:
  // a new profile on this release already holds every default.
  const taskModelsUnstored = storedTaskModels(prefs) === undefined;
  const taskRowDescription = (description: string): string =>
    taskModelsUnstored ? TASK_MODELS_NEED_UPDATE : description;
  // Tasks that never run on a local model (`NO_LOCAL_MODEL_KEYS` in the
  // preference domain) are named on their rows while a local model is chosen.
  const smallTasksAreLocal =
    taskModels.smallTasks !== null &&
    OLLAMA_MODELS.includes(taskModels.smallTasks);
  const codeReviewFollowsLocalDefault =
    taskModels.codeReview === SAME_AS_DEFAULT_TASK_MODEL &&
    defaultSelection(prefs).provider === 'ollama';
  // No task runs on a Gemini model (`defaultIsAntigravity` in the preference
  // domain): a row on "Same as default" keeps its built-in model while the
  // default is one, and says so instead of implying it follows the default.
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
  const botSelection = readDefaultBotModel(prefs);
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
                  // The new default keeps the stored default's thinking
                  // level, not the one this window showed.
                  save(
                    (stored) =>
                      defaultModelPatch(stored, next, {
                        model,
                        thinkingLevel: thinkingLevelForChosenModel(
                          model,
                          defaultSelection(stored).selection.thinkingLevel,
                        ),
                      }),
                    // A host that cannot store an Antigravity default (an
                    // older paired computer, or one that does not know the
                    // model) answers with another default.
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
                // The Settings column's 144px, the width of the model
                // dropdown in the row above.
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
                        if (next === undefined) return;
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
          {/* Live but never placed by the mock: the model a chat runs on
              when it uses credits instead of a subscription. Shown once
              credits can pay or a model is saved. */}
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
                ? // Schedules and If Commands need structured output a local
                  // model does not give reliably, so they keep their hosted
                  // model; the row says so instead of implying they are local.
                  'Chat titles, summaries and other short jobs. Schedules and If Commands still use a hosted model.'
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
                      // A host that does not know the setting drops it.
                      (saved) => saved.defaultBotModelByProvider !== undefined,
                    );
                  }}
                />
              }
            >
              <RowModelNotice
                facts={defaultBotNotice}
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
                          if (next === undefined) return;
                          const shownModel = botSelection.model;
                          // The level was chosen for the model shown; once
                          // another window changed the model, nothing is saved.
                          save(
                            (stored) => {
                              const current = readDefaultBotModel(stored);
                              return current.model === shownModel
                                ? defaultBotModelPatch(stored, {
                                    model: current.model,
                                    thinkingLevel: next,
                                  })
                                : null;
                            },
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
          {/* Live but never placed by the mock: the model the workflow
              monitor runs on. Its switch is on Advanced. It keeps a model
              of its own (no "Same as default"), as it does today. */}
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
              // The workflow monitor clamps its thinking level to this
              // model when it starts (pipeline-advisor.ts).
              save(() => ({ pipelineAdvisorModel: model }));
            }}
          />
        </SettingsGroup>
      </SettingsSection>
      <DesktopModelRoutingSection />
    </SettingsPage>
  );
}
