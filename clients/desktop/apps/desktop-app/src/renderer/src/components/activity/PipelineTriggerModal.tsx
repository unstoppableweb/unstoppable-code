import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import {
  PipelineSourceLabel,
  pipelineOriginLabel,
} from '@canopy/ui-shared/components/EntrySourceLabel';
import { pipelineSupportsExecutionScope } from '@/lib/pipelineExecutionScope';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';
import {
  Stack,
  DialogActionFooter,
  ErrorBanner,
  ErrorState,
  FieldError,
  Notice,
  Surface,
} from '@canopy/ui-shared/components';
import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { DialogModal } from '@/components/shared/DialogModal';
import { LoadingSpinner } from '@/components/shared/loading/spinners/LoadingSpinner';
import { FormField } from '@/components/pipeline/shared/FormField';
import { PipelineShareLabel } from '@/components/pipeline/PipelineShareLabel';
import { SelectField } from '@/components/pipeline/shared/SelectField';
import { TextField } from '@/components/pipeline/shared/TextField';
import { TextAreaField } from '@/components/pipeline/shared/TextAreaField';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { useCollectionList } from '@/hooks/useCollectionList';
import { useMarketplaceList } from '@/hooks/useMarketplaceList';
import { useSkillList } from '@/hooks/useSkillList';
import { useSharedPipelineList } from '@/hooks/useSharedPipelineList';
import { brandText } from '@/lib/brand';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  getAgentModelAvailability,
  WORKSPACE_ROOT_REPO_ID,
  type AgentModelConfig,
} from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { CollectionIndexEntry } from '@canopy/desktop-shared/types/collections';
import type {
  PipelineData,
  PipelineExecutionScope,
  PipelineInfo,
  PipelineInputDef,
  PipelineLookupRequest,
  PipelineModelAlias,
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
  PipelinePluginDefaultPreviewItem,
  PipelinePreferenceLocator,
  PipelineTriggerType,
  ResolvePluginCollectionsResponse,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import { DEFAULT_PIPELINE_SCOPES } from '@canopy/execution-engine/pipelines/scope';
import {
  isSharedPipelineLocalId,
  parseSharedPipelineLocalId,
} from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import type { PluginsCache } from '@canopy/execution-engine/types/plugins';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import {
  resolvePipelineTriggerInputs,
  seedInitialInputValues,
  type TriggerInputResolution,
  validateInputs,
  buildSubmitPayload,
  getVisibleTriggerInputDefs,
  JSON_INPUT_HELPER_TEXT,
} from '@/lib/pipelineTriggerInputs';
import { derivePipelinePreferenceLocator } from '@/lib/pipelinePluginCollections';
import { areAliasPreferencesBlocked } from '@/lib/pipelineModelAliases';
import { useAgentsStore } from '@/stores/agentsStore';
import {
  buildCombinedTriggerRows,
  shouldIncludeSharedRows,
  type PipelineTriggerRow,
} from '@/lib/pipelineTriggerRows';
import {
  pipelineDefinitionPublishesReview,
  type ReviewApprovalReadinessInput,
} from '@canopy/protocol/settings/github-review-approvals';
import { ReviewApprovalLaunchNotice } from '@canopy/ui-app/review-approval-link';
import {
  PIPELINE_PROJECT_INPUT_LABEL,
  PIPELINE_TASK_INPUT_LABEL,
  PipelineProjectSelect,
  PipelineTaskSelect,
  pipelineTaskEntries,
  usePipelineProjectEntries,
  type PipelineProjectKind,
} from '@canopy/ui-app/workflows';
import {
  inferPipelineInputPickers,
  type PipelineInputTaskPlace,
} from '@canopy/execution-engine/pipelines/input-pickers';
import {
  useWorkflowTaskChoices,
  workflowTaskProjectId,
} from '@/lib/workflowTaskChoices';
import { inputDefaultText } from '@/components/workflows/edit/scheduleInputs';
import { CapabilityPackageReadiness } from '@/components/shared/capability-package/CapabilityPackageReadiness';
import {
  isPipelinePackageRunBlocked,
  useCapabilityPackageReadiness,
} from '@/components/shared/capability-package/useCapabilityPackageReadiness';
import { PipelinePluginCollectionsSection } from './PipelinePluginCollectionsSection';
import { PipelineModelAliasesSection } from './PipelineModelAliasesSection';
import { workflowBotInputs } from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import { PipelineTriggerBotInputField } from './PipelineTriggerBotInputField';
import { ChevronLeftMediumIcon as AppCatalogChevronLeftMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import { PipelineGlyph, WatcherEyeIcon } from '@canopy/ui-shared/icons';
import {
  WatcherRecipientPicker,
  type WatcherRecipientGroup,
} from '@/components/watchers/WatcherRecipientPicker';
import { WatcherFollowUpButton } from '@/components/watchers/WatcherFollowUpButton';
import type { PipelineWatcherSelection } from './usePipelineRunWatcher';
import type { AppAdvisorWatcherDestination } from '@canopy/desktop-shared/types';
import {
  rebaseDraftOnSaved,
  stableStringify,
} from './pipelineTriggerModalUtils';
import {
  ChoiceField,
  FormField as SharedFormField,
  SearchField,
  Tooltip,
} from '@canopy/ui-shared';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import {
  Button,
  ListRow,
  SegmentedControl,
} from '@canopy/ui-shared/components';

export interface PipelineRepoChoice {
  repoId: string;
  repoName: string;
}

type SourceFilter =
  | 'all'
  | 'bundled'
  | 'user'
  | 'project'
  | 'shared'
  | 'curated';

const SHARED_SEARCH_DEBOUNCE_MS = 300;
const SHARED_SCROLL_THRESHOLD_PX = 80;

function filterAliasPreferencesToAliases(
  preferences: Record<string, PipelineModelAliasPreference>,
  aliases: PipelineModelAlias[],
): Record<string, PipelineModelAliasPreference> {
  const aliasIds = new Set(aliases.map((alias) => alias.id));
  return Object.fromEntries(
    Object.entries(preferences).filter(([aliasId]) => aliasIds.has(aliasId)),
  );
}

const UNRESOLVED_REQUIRED_BLOCKING_MESSAGE =
  "This workflow can't run until all required workflow plugins are installed locally.";
const SAVE_DEFAULTS_SUCCESS_MESSAGE = 'Saved as local defaults.';
const NO_PIPELINES_FOR_CONTEXT_MESSAGE =
  'No workflows available for this context.';

interface TriggerLabels {
  title: string;
  selectSubtitle: string;
  emptyMessage: string;
}

function sharedPipelineData(
  detail: SharedPipelineDetail,
  localId: string,
): PipelineData {
  const info: PipelineInfo = {
    id: localId,
    name: detail.name,
    filename: '',
    description: detail.description,
    icon: detail.icon,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    triggerTypes: detail.triggerTypes,
    scopes: detail.scopes ?? [...DEFAULT_PIPELINE_SCOPES],
    source: 'shared',
    readonly: !detail.canUpdate,
    serverId: CANOPY_CLOUD_SERVER_ID,
    remoteId: detail.id,
    canUpdate: detail.canUpdate,
    canDelete: detail.canDelete,
    shareScope: detail.shareScope ?? 'private',
    distributionMode: detail.distributionMode ?? 'definition_only',
    ...(detail.owner ? { owner: detail.owner } : {}),
  };
  return { info, content: parsePipelineText(detail.rawPipeline) };
}

export interface PipelinePluginCollectionRunContext {
  preferences: Record<string, PipelinePluginCollectionPreference>;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  modelConfig?: AgentModelConfig;
}

export interface PipelineTriggerModalProps {
  triggerType: PipelineTriggerType;
  labels: TriggerLabels;
  cwd?: string;
  repoChoices?: PipelineRepoChoice[];
  defaultRepoId?: string;
  onRepoChange?: (repoId: string | undefined) => void;
  executionScope?: PipelineExecutionScope;
  executionScopes?: readonly PipelineExecutionScope[];
  contextPending?: boolean;
  runContextReview?: (
    pipeline: PipelineData,
  ) => PipelineRunContextReview | null;
  reloadToken?: number;
  initialPipelineId?: string;
  initialPipelineSource?: PipelineInfo['source'];
  initialInputs?: Record<string, string>;
  startOnSettings?: boolean;
  onClose: () => void;
  onRun: (
    pipelineId: string,
    pipeline: PipelineData,
    inputs: Record<string, string> | undefined,
    selectedRepoId: string | undefined,
    pluginCollectionContext: PipelinePluginCollectionRunContext,
  ) => Promise<void>;
  isRunning?: boolean;
  settingsLocked?: boolean;
  runError?: string | null;
  runErrorRecorded?: boolean;
  onClearError?: () => void;
  runLabel?: string;
  leadingAction?: ReactNode;
  saveModelDefaultsOnSubmit?: boolean;
  initialRunSettings?: {
    modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
    pluginCollectionPreferences?: Record<
      string,
      PipelinePluginCollectionPreference
    >;
    modelConfig?: AgentModelConfig;
    watcher?: PipelineWatcherSelection | null;
  };
  reviewApprovalInputs?: readonly ReviewApprovalReadinessInput[];
  runLoadingLabel?: string;
  ownerDocument?: Document;
  watcherRecipientGroups?: WatcherRecipientGroup[];
  onWatcherSelectionChange?: (
    selection: PipelineWatcherSelection | null,
  ) => void;
}

export interface PipelineRunContextReview {
  fields: ReactNode;
  needsReview: boolean;
  runBlocked: boolean;
  blockedReason?: string;
  targeted: boolean;
  repositoryApplies?: boolean;
  executesElsewhere?: boolean;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'loaded'; pipelines: PipelineData[]; curated: PipelineInfo[] };

type ModalStep = 'select' | 'configure';

function arePreferencesEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

interface SharedPipelineSelectorProps {
  state: ReturnType<typeof useSharedPipelineList>;
  rows: PipelineInfo[];
  onSelect: (remoteId: string, localId: string) => Promise<void>;
  onScroll: (event: React.UIEvent<HTMLDivElement>) => void;
  onOpenAccountSettings: () => void;
  selectedId: string | null;
  hydrating: string | null;
  hydrateError: string | null;
  containerRef: React.MutableRefObject<HTMLDivElement | null>;
}

function SharedPipelineSelector({
  state,
  rows,
  onSelect,
  onScroll,
  onOpenAccountSettings,
  selectedId,
  hydrating,
  hydrateError,
  containerRef,
}: SharedPipelineSelectorProps): JSX.Element {
  const cloudReady = isCanopyCloudConnected(state.cloudAccount);
  if (!state.cloudLoading && !cloudReady) {
    return (
      <div className="flex flex-col py-6 text-center text-s fg-secondary gap-2">
        <div>No {brandText.appName} Cloud account configured.</div>
        <Button
          className="self-center"
          size="compact"
          onClick={onOpenAccountSettings}
        >
          Open account settings
        </Button>
      </div>
    );
  }
  return (
    <Stack gap="inline" data-testid="pipeline-trigger-modal-shared-selector">
      <div
        ref={containerRef}
        onScroll={onScroll}
        className="flex flex-col max-h-72 overflow-y-auto gap-1 [&>*]:shrink-0"
      >
        {state.loading && state.rows.length === 0 && (
          <div className="py-6 text-center text-s fg-secondary">
            Loading shared workflows…
          </div>
        )}
        <ErrorBanner
          errorSource="shared-pipeline-selector"
          className=""
          error={state.error}
        />
        {state.loaded &&
          rows.length === 0 &&
          !state.error &&
          !state.loadingMore &&
          !state.nextCursor && (
            <div className="py-6 text-center text-s fg-secondary">
              {state.rows.length > 0
                ? NO_PIPELINES_FOR_CONTEXT_MESSAGE
                : 'No shared workflows found.'}
            </div>
          )}
        {state.loaded &&
          rows.length === 0 &&
          !state.error &&
          (state.loadingMore || state.nextCursor) && (
            <div className="py-6 text-center text-s fg-secondary">
              Loading shared workflows…
            </div>
          )}
        {rows.map((info) => {
          const isSelected = info.id === selectedId;
          const isHydrating = info.id === hydrating;
          return (
            <Tooltip
              whenClipped="[data-list-row-description]"
              key={info.id}
              label={info.description}
              replayBlock
              disabled={!info.description}
              className="w-full"
              allowShrink
            >
              <ListRow
                key={info.id}
                disabled={isHydrating}
                selected={isSelected}
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => {
                  if (!info.remoteId) return;
                  void onSelect(info.remoteId, info.id);
                }}
                icon={<PipelineGlyph icon={info.icon} />}
                description={
                  info.description ? <span>{info.description}</span> : undefined
                }
                trailing={
                  <span className="inline-flex items-center gap-2">
                    <PipelineShareLabel
                      shareScope={info.shareScope}
                      owner={info.owner}
                    />
                    {isHydrating && <LoadingSpinner />}
                  </span>
                }
              >
                {info.name}
              </ListRow>
            </Tooltip>
          );
        })}
        {state.loadingMore && (
          <div className="py-2 text-center text-xs fg-secondary">
            Loading more…
          </div>
        )}
      </div>
      <ErrorBanner
        errorSource="shared-pipeline-selector-hydrate"
        className=""
        error={hydrateError}
      />
    </Stack>
  );
}

function InputField({
  name,
  def,
  value,
  error,
  onChange,
  disabled,
  projectKind,
  taskPlace,
  placeValue,
  projectPickerAllowed,
}: {
  name: string;
  def: PipelineInputDef;
  value: string;
  error: string | undefined;
  onChange: (name: string, value: string) => void;
  disabled: boolean;
  projectKind: PipelineProjectKind | undefined;
  taskPlace: PipelineInputTaskPlace | undefined;
  placeValue: (input: string) => string;
  projectPickerAllowed: boolean;
}): JSX.Element {
  const inputType = def.type ?? 'string';
  const projectInput =
    inputType === 'string' && def['hint-picker'] === 'project';
  const taskInput = inputType === 'string' && def['hint-picker'] === 'task';
  const projectEntries = usePipelineProjectEntries(
    projectInput && projectPickerAllowed,
    { value, required: def.required === true, projectKind },
  );
  const taskChoices = useWorkflowTaskChoices(
    taskInput && projectPickerAllowed
      ? workflowTaskProjectId(taskPlace, placeValue)
      : null,
  );
  const taskEntries =
    taskChoices === undefined || taskChoices === null
      ? taskChoices
      : pipelineTaskEntries(taskChoices, {
          value,
          required: def.required === true,
        });
  const showProjectPicker =
    projectInput && projectPickerAllowed && projectEntries !== null;
  const showTaskPicker = taskInput && taskEntries !== null;
  const fieldName =
    def.description !== undefined
      ? name
      : projectInput
        ? PIPELINE_PROJECT_INPUT_LABEL
        : showTaskPicker
          ? PIPELINE_TASK_INPUT_LABEL
          : name;
  const label = def.required ? `${fieldName} *` : fieldName;
  const hint =
    inputType === 'json'
      ? (def.description ?? JSON_INPUT_HELPER_TEXT)
      : def.description;

  return (
    <FormField
      label={label}
      htmlFor={`trigger-input-${name}`}
      hint={hint}
      error={error}
    >
      {showProjectPicker ? (
        <PipelineProjectSelect
          id={`trigger-input-${name}`}
          data-testid={`trigger-input-project-${name}`}
          aria-invalid={error ? true : undefined}
          entries={projectEntries}
          value={value}
          onChange={(next) => onChange(name, next)}
          disabled={disabled}
        />
      ) : showTaskPicker ? (
        <PipelineTaskSelect
          id={`trigger-input-${name}`}
          data-testid={`trigger-input-task-${name}`}
          aria-invalid={error ? true : undefined}
          entries={taskEntries}
          value={value}
          onChange={(next) => onChange(name, next)}
          disabled={disabled}
        />
      ) : inputType === 'choice' && def.options ? (
        <SelectField
          id={`trigger-input-${name}`}
          value={value}
          onChange={(e) => onChange(name, e.target.value)}
          options={def.options.map((opt) => ({ value: opt, label: opt }))}
          placeholder="Select…"
          disabled={disabled}
        />
      ) : inputType === 'boolean' ? (
        <SelectField
          id={`trigger-input-${name}`}
          value={value}
          onChange={(e) => onChange(name, e.target.value)}
          options={[
            { value: 'true', label: 'True' },
            { value: 'false', label: 'False' },
          ]}
          placeholder={def.required ? 'Select…' : '(unset)'}
          disabled={disabled}
        />
      ) : inputType === 'number' ? (
        <TextField
          id={`trigger-input-${name}`}
          type="number"
          value={value}
          onChange={(e) => onChange(name, e.target.value)}
          min={def.min}
          max={def.max}
          placeholder={def.description ?? ''}
          disabled={disabled}
        />
      ) : inputType === 'json' ? (
        <TextAreaField
          id={`trigger-input-${name}`}
          data-testid={`trigger-input-json-${name}`}
          value={value}
          onChange={(e) => onChange(name, e.target.value)}
          placeholder={JSON_INPUT_HELPER_TEXT}
          spellCheck={false}
          disabled={disabled}
        />
      ) : (
        <TextField
          id={`trigger-input-${name}`}
          value={value}
          onChange={(e) => onChange(name, e.target.value)}
          placeholder={def.description ?? ''}
          disabled={disabled}
        />
      )}
    </FormField>
  );
}

function resolveInitialRepoId(
  choices: PipelineRepoChoice[] | undefined,
  defaultRepoId: string | undefined,
): string | undefined {
  if (!choices || choices.length === 0) return undefined;
  if (defaultRepoId && choices.some((c) => c.repoId === defaultRepoId)) {
    return defaultRepoId;
  }
  const rootChoice = choices.find((c) => c.repoId === WORKSPACE_ROOT_REPO_ID);
  return rootChoice?.repoId ?? choices[0].repoId;
}

function buildCollectionCatalogSignature(args: {
  skills: readonly InstalledSkillInfo[];
  marketplaceCache: PluginsCache | null;
  collections: readonly CollectionIndexEntry[];
}): string {
  const skillParts = args.skills
    .map((skill) =>
      [
        skill.sourceId,
        skill.name,
        skill.updatedAt,
        skill.shareableSource
          ? JSON.stringify(skill.shareableSource)
          : 'local-only',
      ].join('\0'),
    )
    .sort();
  const pluginParts = (args.marketplaceCache?.marketplaces ?? [])
    .flatMap((marketplace) =>
      marketplace.plugins.map((plugin) =>
        [
          marketplace.id,
          marketplace.sourceUrl,
          marketplace.lastUpdated,
          plugin.name,
          plugin.externalSource?.url ?? '',
          plugin.cachePath ?? '',
          plugin.cachedAt ?? '',
        ].join('\0'),
      ),
    )
    .sort();
  const collectionParts = args.collections
    .map((collection) =>
      [
        collection.id,
        collection.updatedAt,
        collection.skillCount,
        collection.pluginCount,
      ].join('\0'),
    )
    .sort();

  return [
    skillParts.join('\n'),
    args.marketplaceCache?.lastRefreshed ?? '',
    pluginParts.join('\n'),
    collectionParts.join('\n'),
  ].join('\n---\n');
}

export function PipelineTriggerModal({
  triggerType,
  labels,
  cwd,
  repoChoices,
  defaultRepoId,
  onRepoChange,
  executionScope = 'directory',
  executionScopes,
  contextPending = false,
  runContextReview,
  reloadToken = 0,
  initialPipelineId,
  initialPipelineSource,
  initialInputs,
  startOnSettings = false,
  onClose,
  onRun,
  isRunning = false,
  settingsLocked = false,
  runError = null,
  runErrorRecorded = false,
  onClearError,
  runLabel = 'Run',
  leadingAction,
  saveModelDefaultsOnSubmit = true,
  initialRunSettings,
  runLoadingLabel = 'Running…',
  reviewApprovalInputs,
  ownerDocument,
  watcherRecipientGroups,
  onWatcherSelectionChange,
}: PipelineTriggerModalProps): JSX.Element {
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading' });
  const surfaceScopes = useMemo(
    () => executionScopes ?? [executionScope],
    [executionScope, executionScopes],
  );
  const supportsSurface = useCallback(
    (info: PipelineInfo): boolean =>
      surfaceScopes.some(
        (scope) =>
          (scope !== 'global' || info.source !== 'project') &&
          pipelineSupportsExecutionScope(info, scope),
      ),
    [surfaceScopes],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [step, setStep] = useState<ModalStep>('select');
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [inputErrors, setInputErrors] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [selectedRepoId, setSelectedRepoId] = useState<string | undefined>(() =>
    resolveInitialRepoId(repoChoices, defaultRepoId),
  );
  const [fastMode, setFastMode] = useState(false);

  const earlierRunSettings = useRef(initialRunSettings);
  const [watcherEnabled, setWatcherEnabled] = useState(
    () => (initialRunSettings?.watcher ?? null) !== null,
  );
  const [watcherRecipient, setWatcherRecipient] =
    useState<AppAdvisorWatcherDestination | null>(
      () => initialRunSettings?.watcher?.destination ?? null,
    );
  const [watcherFollowUp, setWatcherFollowUp] = useState(
    () => initialRunSettings?.watcher?.followUpInstruction ?? '',
  );

  const [collectionDraft, setCollectionDraft] = useState<
    Record<string, PipelinePluginCollectionPreference>
  >({});
  const [collectionDefaultsBaseline, setCollectionDefaultsBaseline] = useState<
    Record<string, PipelinePluginCollectionPreference>
  >({});
  const [collectionPreview, setCollectionPreview] = useState<
    PipelinePluginDefaultPreviewItem[]
  >([]);
  const [collectionValidation, setCollectionValidation] = useState<
    ResolvePluginCollectionsResponse['validation'] | null
  >(null);
  const [collectionError, setCollectionError] = useState<string | null>(null);
  const [collectionResolving, setCollectionResolving] = useState(false);
  const [collectionDraftSeededFor, setCollectionDraftSeededFor] = useState<
    string | null
  >(null);

  const [aliasDraft, setAliasDraft] = useState<
    Record<string, PipelineModelAliasPreference>
  >({});
  const [aliasDefaultsBaseline, setAliasDefaultsBaseline] = useState<
    Record<string, PipelineModelAliasPreference>
  >({});
  const [aliasDraftSeededFor, setAliasDraftSeededFor] = useState<string | null>(
    null,
  );

  const agents = useAgentsStore((s) => s.agents);
  const agentsLoaded = useAgentsStore((s) => s.loaded);
  const loadAgents = useAgentsStore((s) => s.load);
  useEffect(() => {
    if (!agentsLoaded) {
      void loadAgents();
    }
  }, [agentsLoaded, loadAgents]);

  const [disabledPipelineIds, setDisabledPipelineIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  useEffect(() => {
    let cancelled = false;
    window.api
      .loadPreferences()
      .then((preferences) => {
        if (cancelled) return;
        setFastMode(
          earlierRunSettings.current?.modelConfig?.fastMode ??
            preferences.providerModelConfigDefaults?.codex?.fastMode ??
            preferences.codexFastModeDefaultEnabled ??
            false,
        );
        setDisabledPipelineIds(new Set(preferences.disabledPipelineIds ?? []));
      })
      .catch(() => undefined);
    return (): void => {
      cancelled = true;
    };
  }, []);

  const sharedList = useSharedPipelineList({ triggerType });
  const {
    loadMoreShared,
    refreshShared,
    setFilters: setSharedFilters,
    cloudAccount: sharedCloudAccount,
    rows: sharedRows,
    loading: sharedLoading,
    loadingMore: sharedLoadingMore,
    loaded: sharedLoaded,
    nextCursor: sharedNextCursor,
  } = sharedList;
  const triggerScopedSharedRows = useMemo(
    () =>
      sharedRows.filter(
        (info) =>
          !disabledPipelineIds.has(info.id) &&
          (!info.triggerTypes || info.triggerTypes.includes(triggerType)),
      ),
    [sharedRows, triggerType, disabledPipelineIds],
  );

  const scopedSharedRows = useMemo(
    (): PipelineInfo[] => triggerScopedSharedRows.filter(supportsSurface),
    [triggerScopedSharedRows, supportsSurface],
  );

  const triggerScopedSharedList = useMemo(
    () => ({
      ...sharedList,
      rows: triggerScopedSharedRows,
    }),
    [sharedList, triggerScopedSharedRows],
  );
  const cloudReady = isCanopyCloudConnected(sharedCloudAccount);
  const [sharedHydratedById, setSharedHydratedById] = useState<
    Record<string, PipelineData>
  >({});
  const [sharedHydrating, setSharedHydrating] = useState<string | null>(null);
  const [sharedHydrateError, setSharedHydrateError] = useState<string | null>(
    null,
  );
  const selectionGeneration = useRef(0);
  const defaultsGeneration = useRef(0);
  useEffect(() => {
    selectionGeneration.current += 1;
    setSharedHydratedById({});
    setSharedHydrating(null);
    setSharedHydrateError(null);
    setSelectedId((id) =>
      id?.startsWith('curated:') || id?.startsWith('shared:') ? null : id,
    );
    return (): void => {
      selectionGeneration.current += 1;
    };
  }, [sharedCloudAccount]);
  useEffect(() => {
    selectionGeneration.current += 1;
    setSharedHydrating(null);
  }, [searchQuery, sourceFilter]);
  const sharedListContainerRef = useRef<HTMLDivElement | null>(null);
  const debouncedSearchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [defaultsSavesInFlight, setDefaultsSavesInFlight] = useState(0);
  const [saveDefaultsState, setSaveDefaultsState] = useState<
    | { status: 'idle' }
    | { status: 'saving' }
    | { status: 'saved' }
    | { status: 'error'; message: string }
  >({ status: 'idle' });
  const { skills: catalogSkills, refresh: refreshSkills } = useSkillList();
  const { cache: catalogMarketplaceCache, refresh: refreshMarketplaces } =
    useMarketplaceList();
  const { collections: catalogCollections, refresh: refreshCollections } =
    useCollectionList();
  const collectionCatalogSignature = useMemo(
    () =>
      buildCollectionCatalogSignature({
        skills: catalogSkills,
        marketplaceCache: catalogMarketplaceCache,
        collections: catalogCollections,
      }),
    [catalogCollections, catalogMarketplaceCache, catalogSkills],
  );

  useEffect(() => {
    setSelectedRepoId((prev) => {
      if (!repoChoices || repoChoices.length === 0) return undefined;
      if (prev && repoChoices.some((c) => c.repoId === prev)) return prev;
      return resolveInitialRepoId(repoChoices, defaultRepoId);
    });
  }, [repoChoices, defaultRepoId]);

  useEffect(() => {
    onRepoChange?.(selectedRepoId);
  }, [onRepoChange, selectedRepoId]);

  const showRepoDropdown = (repoChoices?.length ?? 0) > 1;

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      if (contextPending) return;
      try {
        const [listResult, projectResult, disabledAtLoad] = await Promise.all([
          window.pipelines.list(),
          cwd
            ? window.pipelines.discoverProject(cwd)
            : Promise.resolve({ success: true, data: [] }),
          initialPipelineId && initialPipelineSource !== undefined
            ? loadDisabledPipelineIdsBestEffort()
            : Promise.resolve(new Set<string>()),
        ]);
        if (cancelled) return;

        const allInfos = [
          ...(listResult.success && listResult.data ? listResult.data : []),
          ...(projectResult.success && projectResult.data
            ? projectResult.data
            : []),
        ];

        if (allInfos.length === 0 && !listResult.success) {
          setLoadState({
            status: 'error',
            message: listResult.error ?? 'Failed to load workflows',
          });
          return;
        }

        const buildLookup = (info: PipelineInfo): PipelineLookupRequest => {
          if (info.source === 'project' && cwd && info.filePath) {
            return { id: info.id, cwd, filePath: info.filePath };
          }
          return info.id;
        };

        const results = await Promise.all(
          allInfos
            .filter((info) => info.source !== 'curated')
            .map((info) => window.pipelines.get(buildLookup(info))),
        );
        if (cancelled) return;

        const loaded = results
          .flatMap((r) => (r.success && r.data ? [r.data] : []))
          .filter((p) => getTriggerTypes(p.content.on).includes(triggerType));

        setLoadState({
          status: 'loaded',
          pipelines: loaded,
          curated: allInfos.filter((info) => info.source === 'curated'),
        });
        if (
          initialPipelineId &&
          loaded.some(
            (p) =>
              p.info.id === initialPipelineId &&
              (initialPipelineSource === undefined ||
                (p.info.source === initialPipelineSource &&
                  !disabledAtLoad.has(initialPipelineId) &&
                  supportsSurface(p.info))),
          )
        ) {
          setSelectedId((prev) => prev ?? initialPipelineId);
        } else if (
          initialPipelineId &&
          allInfos.some(
            (info) =>
              info.source === 'curated' &&
              info.id === initialPipelineId &&
              info.triggerTypes?.includes(triggerType) &&
              supportsSurface(info),
          )
        ) {
          const generation = ++selectionGeneration.current;
          setSharedHydrating(initialPipelineId);
          try {
            const result = await window.pipelines.get({
              source: 'curated',
              id: initialPipelineId,
            });
            if (cancelled || generation !== selectionGeneration.current) return;
            if (!result.success || !result.data)
              throw new Error(
                result.error ?? 'Failed to download curated workflow',
              );
            if (
              !getTriggerTypes(result.data.content.on).includes(triggerType) ||
              !supportsSurface(result.data.info)
            ) {
              throw new Error(
                'This workflow no longer supports this trigger or execution scope. Refresh the workflow list.',
              );
            }
            const data = result.data;
            setSharedHydratedById((prev) => ({
              ...prev,
              [initialPipelineId]: data,
            }));
            setSelectedId(initialPipelineId);
          } catch (err) {
            if (cancelled || generation !== selectionGeneration.current) return;
            setSharedHydrateError(
              err instanceof Error
                ? err.message
                : 'Failed to download curated workflow',
            );
          } finally {
            if (!cancelled && generation === selectionGeneration.current)
              setSharedHydrating(null);
          }
        } else if (initialPipelineId && initialPipelineSource === 'shared') {
          const shared = parseSharedPipelineLocalId(initialPipelineId);
          if (shared === null) return;
          const generation = ++selectionGeneration.current;
          setSharedHydrating(initialPipelineId);
          try {
            const result = await window.pipelines.getShared({
              remoteId: shared.remoteId,
            });
            if (cancelled || generation !== selectionGeneration.current) return;
            if (!result.success || !result.data)
              throw new Error(result.error ?? 'Failed to load shared workflow');
            const data = sharedPipelineData(result.data, initialPipelineId);
            if (
              !getTriggerTypes(data.content.on).includes(triggerType) ||
              !supportsSurface(data.info)
            )
              return;
            setSharedHydratedById((prev) => ({
              ...prev,
              [initialPipelineId]: data,
            }));
            setSelectedId((prev) => prev ?? initialPipelineId);
          } catch (err) {
            reportClientAppError(err);
            if (cancelled || generation !== selectionGeneration.current) return;
            setSharedHydrateError(
              err instanceof Error
                ? err.message
                : 'Failed to load shared workflow',
            );
          } finally {
            if (!cancelled && generation === selectionGeneration.current)
              setSharedHydrating(null);
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const message =
            err instanceof Error
              ? err.message
              : 'Unknown error loading workflows';
          setLoadState({ status: 'error', message });
        }
      }
    }

    void load();
    return (): void => {
      cancelled = true;
    };
  }, [
    triggerType,
    cwd,
    contextPending,
    initialPipelineId,
    initialPipelineSource,
    sharedCloudAccount,
    supportsSurface,
    reloadToken,
  ]);

  const selectedPipeline = useMemo((): PipelineData | null => {
    if (!selectedId) return null;
    if (
      isSharedPipelineLocalId(selectedId) ||
      selectedId.startsWith('curated:')
    ) {
      return sharedHydratedById[selectedId] ?? null;
    }
    if (loadState.status !== 'loaded') return null;
    return loadState.pipelines.find((p) => p.info.id === selectedId) ?? null;
  }, [loadState, selectedId, sharedHydratedById]);

  const selectedPipelineLocator = useMemo(
    () =>
      selectedPipeline
        ? derivePipelinePreferenceLocator(selectedPipeline.info)
        : null,
    [selectedPipeline],
  );

  const readinessLookup = useMemo((): PipelineLookupRequest | null => {
    if (!selectedPipeline) return null;
    if (selectedPipeline.info.source === 'shared') {
      return selectedPipeline.info.remoteId &&
        selectedPipeline.info.distributionMode === 'package'
        ? { source: 'shared', remoteId: selectedPipeline.info.remoteId }
        : null;
    }
    if (
      selectedPipeline.info.source !== 'user' &&
      selectedPipeline.info.source !== 'bundled'
    ) {
      return null;
    }
    return {
      id: selectedPipeline.info.id,
      source: selectedPipeline.info.source,
    };
  }, [selectedPipeline]);
  const readinessOwner = useMemo(
    () =>
      readinessLookup
        ? ({ kind: 'pipeline', pipeline: readinessLookup } as const)
        : null,
    [readinessLookup],
  );
  const { readiness: packageReadiness, loading: packageReadinessLoading } =
    useCapabilityPackageReadiness(readinessOwner);
  const packageSetupBlocked = isPipelinePackageRunBlocked(packageReadiness);

  const hasCollections =
    (selectedPipeline?.content.plugin_collections?.length ?? 0) > 0;
  const collectionDraftSeeded =
    !hasCollections ||
    (selectedPipeline !== null &&
      collectionDraftSeededFor === selectedPipeline.info.id);

  const pipelineAliases = useMemo<PipelineModelAlias[]>(
    () => selectedPipeline?.content.model_aliases ?? [],
    [selectedPipeline],
  );
  const hasAliases = pipelineAliases.length > 0;
  const aliasDraftSeeded =
    !hasAliases ||
    (selectedPipeline !== null &&
      aliasDraftSeededFor === selectedPipeline.info.id);
  const aliasReadyToRun = !hasAliases || aliasDraftSeeded;
  useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const aliasesBlocked =
    hasAliases &&
    areAliasPreferencesBlocked(pipelineAliases, aliasDraft, {
      pluginCollectionIds: new Set(
        (selectedPipeline?.content.plugin_collections ?? []).map((c) => c.id),
      ),
      isAgentRouteAvailable: (route: string): boolean =>
        getAgentModelAvailability(route).available,
      availableAgentIds: new Set(agents.map((agent) => agent.id)),
    });

  const viewerId = cloudReady
    ? (sharedCloudAccount?.account?.id ?? null)
    : null;
  const combinedRows = useMemo((): PipelineTriggerRow[] => {
    if (loadState.status !== 'loaded') return [];
    return buildCombinedTriggerRows({
      localPipelines: loadState.pipelines,
      curatedRows: loadState.curated,
      sharedRows: triggerScopedSharedRows,
      sourceFilter,
      searchQuery,
      triggerType,
      disabledIds: disabledPipelineIds,
      viewerId,
      isListed: supportsSurface,
    });
  }, [
    loadState,
    searchQuery,
    sourceFilter,
    triggerScopedSharedRows,
    triggerType,
    disabledPipelineIds,
    viewerId,
    supportsSurface,
  ]);

  const scopedRows = useMemo(
    (): PipelineTriggerRow[] =>
      combinedRows.filter((row) => supportsSurface(row.info)),
    [combinedRows, supportsSurface],
  );

  const hiddenOnlyByScope = combinedRows.length > 0 && scopedRows.length === 0;

  const sharedHasPendingOrRows = useMemo((): boolean => {
    if (!shouldIncludeSharedRows(sourceFilter)) return false;
    if (!cloudReady) return false;
    if (sharedLoading || sharedLoadingMore) return true;
    if (sharedNextCursor) return true;
    return scopedSharedRows.length > 0;
  }, [
    cloudReady,
    sharedNextCursor,
    scopedSharedRows,
    sharedLoading,
    sharedLoadingMore,
    sourceFilter,
  ]);

  const anySharedLoadingMore = sharedLoadingMore;

  const sourceFilterOptions = useMemo((): SourceFilter[] => {
    const localSources =
      loadState.status === 'loaded'
        ? new Set([
            ...loadState.pipelines.map((p) => p.info.source),
            ...loadState.curated.map((info) => info.source),
          ])
        : new Set<PipelineInfo['source']>();
    const hasSharedAccount = cloudReady;
    if (localSources.size <= 1 && !hasSharedAccount) return [];
    const options: SourceFilter[] = ['all'];
    if (localSources.has('user')) options.push('user');
    if (localSources.has('project')) options.push('project');
    if (localSources.has('bundled')) options.push('bundled');
    if (localSources.has('curated')) options.push('curated');
    if (hasSharedAccount) options.push('shared');
    return options;
  }, [loadState, cloudReady]);

  useEffect(() => {
    if (!cloudReady) return;
    if (sharedLoaded || sharedLoading) return;
    void refreshShared();
  }, [cloudReady, refreshShared, sharedLoaded, sharedLoading]);

  useEffect(() => {
    if (!shouldIncludeSharedRows(sourceFilter)) {
      if (debouncedSearchTimerRef.current) {
        clearTimeout(debouncedSearchTimerRef.current);
        debouncedSearchTimerRef.current = null;
      }
      return;
    }
    if (debouncedSearchTimerRef.current) {
      clearTimeout(debouncedSearchTimerRef.current);
    }
    debouncedSearchTimerRef.current = setTimeout(() => {
      setSharedFilters({
        triggerType,
        q: searchQuery.trim() || undefined,
      });
    }, SHARED_SEARCH_DEBOUNCE_MS);
    return (): void => {
      if (debouncedSearchTimerRef.current) {
        clearTimeout(debouncedSearchTimerRef.current);
        debouncedSearchTimerRef.current = null;
      }
    };
  }, [searchQuery, setSharedFilters, sourceFilter, triggerType]);

  const handleListScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>): void => {
      const target = event.currentTarget;
      const distanceFromBottom =
        target.scrollHeight - target.scrollTop - target.clientHeight;
      if (distanceFromBottom > SHARED_SCROLL_THRESHOLD_PX) return;
      if (sourceFilter !== 'shared' && sourceFilter !== 'all') return;
      void loadMoreShared();
    },
    [loadMoreShared, sourceFilter],
  );

  useEffect(() => {
    if (!shouldIncludeSharedRows(sourceFilter)) return;
    if (!cloudReady || !sharedLoaded) return;
    if (sharedLoading || sharedLoadingMore) return;
    if (!sharedNextCursor || scopedSharedRows.length > 0) return;
    void loadMoreShared();
  }, [
    cloudReady,
    loadMoreShared,
    scopedSharedRows.length,
    sharedLoaded,
    sharedLoading,
    sharedLoadingMore,
    sharedNextCursor,
    sourceFilter,
  ]);

  const handleSelectCurated = async (info: PipelineInfo): Promise<void> => {
    const generation = ++selectionGeneration.current;
    setSelectedId(null);
    setSharedHydrating(info.id);
    setSharedHydrateError(null);
    try {
      const result = await window.pipelines.get({
        source: 'curated',
        id: info.id,
      });
      if (generation !== selectionGeneration.current) return;
      if (!result.success || !result.data) {
        throw new Error(result.error ?? 'Failed to download curated workflow');
      }
      if (
        !getTriggerTypes(result.data.content.on).includes(triggerType) ||
        !supportsSurface(result.data.info)
      ) {
        throw new Error(
          'This workflow no longer supports this trigger or execution scope. Refresh the workflow list.',
        );
      }
      const data = result.data;
      setSharedHydratedById((prev) => ({ ...prev, [info.id]: data }));
      handleSelectPipeline(info.id);
    } catch (error) {
      if (generation !== selectionGeneration.current) return;
      setSharedHydrateError(
        error instanceof Error
          ? error.message
          : 'Failed to download curated workflow',
      );
    } finally {
      if (generation === selectionGeneration.current) setSharedHydrating(null);
    }
  };

  const handleSelectShared = useCallback(
    async (remoteId: string, localId: string): Promise<void> => {
      const generation = ++selectionGeneration.current;
      setSelectedId(null);
      if (!sharedHydratedById[localId]) {
        setSharedHydrating(localId);
        setSharedHydrateError(null);
        try {
          const result = await window.pipelines.getShared({ remoteId });
          if (generation !== selectionGeneration.current) return;
          if (!result.success || !result.data) {
            setSharedHydrateError(
              result.error ?? 'Failed to load shared workflow',
            );
            return;
          }
          const data = sharedPipelineData(result.data, localId);
          setSharedHydratedById((prev) => ({ ...prev, [localId]: data }));
        } catch (err: unknown) {
          if (generation !== selectionGeneration.current) return;
          setSharedHydrateError(
            err instanceof Error
              ? err.message
              : 'Failed to load shared workflow',
          );
          return;
        } finally {
          if (generation === selectionGeneration.current)
            setSharedHydrating(null);
        }
      }
      handleSelectPipeline(localId);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedHydratedById],
  );

  const selectedInputState = useMemo((): TriggerInputResolution => {
    return resolvePipelineTriggerInputs(
      selectedPipeline?.content ?? null,
      triggerType,
    );
  }, [selectedPipeline, triggerType]);

  const selectedInputDefs = useMemo(
    () => getVisibleTriggerInputDefs(selectedInputState.inputDefs),
    [selectedInputState.inputDefs],
  );
  const selectedInputPickers = useMemo(
    () => inferPipelineInputPickers(selectedPipeline?.content ?? null),
    [selectedPipeline],
  );
  const placeValue = useCallback(
    (input: string): string => {
      const held = Object.prototype.hasOwnProperty.call(inputValues, input)
        ? inputValues[input]
        : undefined;
      if (typeof held === 'string' && held !== '') return held;
      const defs = selectedInputState.inputDefs;
      return (
        inputDefaultText(
          Object.prototype.hasOwnProperty.call(defs, input)
            ? defs[input]?.default
            : undefined,
        ) ?? ''
      );
    },
    [inputValues, selectedInputState.inputDefs],
  );
  const selectedBotInputs = useMemo(
    (): ReadonlySet<string> =>
      new Set(workflowBotInputs(selectedPipeline?.content ?? null).keys()),
    [selectedPipeline],
  );
  const selectedPipelineError = selectedInputState.error;
  const hasInputs = Object.keys(selectedInputDefs).length > 0;
  const packageNeedsReview =
    packageReadiness !== null &&
    (packageReadiness.status !== 'ready' ||
      packageReadiness.requirements.some(
        (requirement) => requirement.status !== 'available',
      ));
  const runContext =
    selectedPipeline && runContextReview
      ? runContextReview(selectedPipeline)
      : null;
  const needsRunContextReview = runContext?.needsReview ?? false;
  const runContextBlocked = runContext?.runBlocked ?? false;
  const runContextBlockedReason = runContextBlocked
    ? runContext?.blockedReason
    : undefined;
  const showTargetControls = runContext?.targeted ?? true;
  const showRepositoryChoice =
    runContext?.repositoryApplies ?? showTargetControls;
  const runsOnThisComputer = runContext?.executesElsewhere !== true;
  const localSetupBlocked = packageSetupBlocked && runsOnThisComputer;
  const hasConfigurationStep =
    hasInputs ||
    hasCollections ||
    hasAliases ||
    packageNeedsReview ||
    needsRunContextReview;

  useEffect(() => {
    let cancelled = false;
    defaultsGeneration.current += 1;
    setSaveDefaultsState({ status: 'idle' });
    setCollectionError(null);
    setCollectionDraftSeededFor(null);

    if (!selectedPipeline || !hasCollections) {
      setCollectionDraft({});
      setCollectionDefaultsBaseline({});
      setCollectionPreview([]);
      setCollectionValidation(null);
      setCollectionDraftSeededFor(selectedPipeline?.info.id ?? null);
      return (): void => {
        cancelled = true;
      };
    }
    const selectedPipelineContent = selectedPipeline.content;
    const selectedPipelineId = selectedPipeline.info.id;

    async function seed(): Promise<void> {
      setCollectionResolving(true);
      try {
        const result = await window.pipelines.resolvePluginCollections({
          pipeline: selectedPipelineContent,
          ...(selectedPipelineLocator
            ? { pipelinePreferenceLocator: selectedPipelineLocator }
            : {}),
        });
        if (cancelled) return;
        if (!result.success || !result.data) {
          setCollectionError(
            result.error ?? 'Failed to load workflow plugin collections',
          );
          setCollectionPreview([]);
          setCollectionValidation(null);
          setCollectionDraft({});
          setCollectionDraftSeededFor(selectedPipelineId);
          return;
        }
        const effective = result.data.effectivePreferences;
        const earlier =
          selectedPipelineId === initialPipelineId
            ? earlierRunSettings.current?.pluginCollectionPreferences
            : undefined;
        setCollectionDraft(
          earlier === undefined
            ? effective
            : {
                ...effective,
                ...Object.fromEntries(
                  Object.entries(earlier).filter(
                    ([collectionId]) => collectionId in effective,
                  ),
                ),
              },
        );
        setCollectionDefaultsBaseline(effective);
        setCollectionPreview(result.data.previewItems);
        setCollectionValidation(result.data.validation);
        setCollectionDraftSeededFor(selectedPipelineId);
      } catch (err: unknown) {
        if (cancelled) return;
        setCollectionError(
          err instanceof Error
            ? err.message
            : 'Failed to load workflow plugin collections',
        );
        setCollectionPreview([]);
        setCollectionValidation(null);
        setCollectionDraft({});
        setCollectionDraftSeededFor(selectedPipelineId);
      } finally {
        if (!cancelled) {
          setCollectionResolving(false);
        }
      }
    }

    void seed();
    return (): void => {
      cancelled = true;
    };
  }, [
    selectedPipeline,
    hasCollections,
    selectedPipelineLocator,
    initialPipelineId,
  ]);

  useEffect(() => {
    let cancelled = false;
    setAliasDraftSeededFor(null);

    if (!selectedPipeline || !hasAliases) {
      setAliasDraft({});
      setAliasDefaultsBaseline({});
      setAliasDraftSeededFor(selectedPipeline?.info.id ?? null);
      return (): void => {
        cancelled = true;
      };
    }
    const selectedPipelineId = selectedPipeline.info.id;
    const selectedPipelineAliases =
      selectedPipeline.content.model_aliases ?? [];

    async function seedAliases(): Promise<void> {
      try {
        const result = await window.pipelines.loadModelAliasPreferences({
          ...(selectedPipelineLocator
            ? { pipelinePreferenceLocator: selectedPipelineLocator }
            : {}),
        });
        if (cancelled) return;
        const preferences = filterAliasPreferencesToAliases(
          result.success && result.data ? result.data.preferences : {},
          selectedPipelineAliases,
        );
        const earlier =
          selectedPipelineId === initialPipelineId
            ? earlierRunSettings.current?.modelAliasPreferences
            : undefined;
        setAliasDraft(
          earlier === undefined
            ? preferences
            : {
                ...preferences,
                ...filterAliasPreferencesToAliases(
                  earlier,
                  selectedPipelineAliases,
                ),
              },
        );
        setAliasDefaultsBaseline(preferences);
        setAliasDraftSeededFor(selectedPipelineId);
      } catch {
        if (cancelled) return;
        setAliasDraft({});
        setAliasDefaultsBaseline({});
        setAliasDraftSeededFor(selectedPipelineId);
      }
    }

    void seedAliases();
    return (): void => {
      cancelled = true;
    };
  }, [
    selectedPipeline,
    hasAliases,
    selectedPipelineLocator,
    initialPipelineId,
  ]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedPipeline || !hasCollections || !collectionDraftSeeded) return;
    const selectedPipelineContent = selectedPipeline.content;

    async function refresh(): Promise<void> {
      setCollectionResolving(true);
      try {
        const result = await window.pipelines.resolvePluginCollections({
          pipeline: selectedPipelineContent,
          ...(selectedPipelineLocator
            ? { pipelinePreferenceLocator: selectedPipelineLocator }
            : {}),
          draftPreferences: collectionDraft,
        });
        if (cancelled) return;
        if (!result.success || !result.data) {
          setCollectionError(
            result.error ?? 'Failed to refresh workflow plugin collections',
          );
          return;
        }
        setCollectionError(null);
        setCollectionPreview(result.data.previewItems);
        setCollectionValidation(result.data.validation);
      } catch (err: unknown) {
        if (cancelled) return;
        setCollectionError(
          err instanceof Error
            ? err.message
            : 'Failed to refresh workflow plugin collections',
        );
      } finally {
        if (!cancelled) {
          setCollectionResolving(false);
        }
      }
    }

    void refresh();
    return (): void => {
      cancelled = true;
    };
  }, [
    collectionCatalogSignature,
    collectionDraft,
    collectionDraftSeeded,
    hasCollections,
    selectedPipeline,
    selectedPipelineLocator,
  ]);

  useEffect(() => {
    if (!hasCollections) {
      return undefined;
    }

    function refreshCatalogs(): void {
      void Promise.all([
        refreshSkills(),
        refreshMarketplaces(),
        refreshCollections(),
      ]);
    }

    window.addEventListener('focus', refreshCatalogs);
    return (): void => {
      window.removeEventListener('focus', refreshCatalogs);
    };
  }, [hasCollections, refreshCollections, refreshMarketplaces, refreshSkills]);

  const handleCollectionPreferenceChange = useCallback(
    (collectionId: string, next: PipelinePluginCollectionPreference): void => {
      setCollectionDraft((prev) => ({
        ...prev,
        [collectionId]: next,
      }));
      setSaveDefaultsState({ status: 'idle' });
    },
    [],
  );

  const handleAliasPreferenceChange = useCallback(
    (aliasId: string, next: PipelineModelAliasPreference | undefined): void => {
      setAliasDraft((prev) => {
        if (next === undefined) {
          if (!(aliasId in prev)) return prev;
          const copy = { ...prev };
          delete copy[aliasId];
          return copy;
        }
        return { ...prev, [aliasId]: next };
      });
      setSaveDefaultsState({ status: 'idle' });
    },
    [],
  );

  const hasUnresolvedRequiredDefaults = useMemo(() => {
    return collectionPreview.some(
      (item) => item.required && item.matchState !== 'matched',
    );
  }, [collectionPreview]);

  const collectionReadyToRun = !hasCollections || collectionDraftSeeded;

  const canSaveDefaults =
    Boolean(selectedPipelineLocator) &&
    (hasCollections || hasAliases) &&
    collectionDraftSeeded &&
    aliasDraftSeeded &&
    collectionError === null &&
    saveDefaultsState.status !== 'saving' &&
    defaultsSavesInFlight === 0;

  const handleSaveDefaults = useCallback(async (): Promise<void> => {
    if (!selectedPipelineLocator) return;
    const generation = defaultsGeneration.current;
    const reseeded = (): boolean => generation !== defaultsGeneration.current;
    setSaveDefaultsState({ status: 'saving' });
    setDefaultsSavesInFlight((count) => count + 1);
    let failure: string | null = null;
    try {
      if (hasCollections) {
        const result = await window.pipelines.savePluginCollectionPreferences({
          pipelinePreferenceLocator: selectedPipelineLocator,
          preferences: collectionDraft,
          basePreferences: collectionDefaultsBaseline,
        });
        if (!result.success || !result.data) {
          failure = result.error ?? 'Failed to save workflow defaults';
        } else if (result.data.ok === false) {
          failure = 'This workflow cannot save defaults locally.';
        } else if (!reseeded()) {
          const merged = result.data.merged ? result.data.preferences : null;
          if (merged) {
            setCollectionDraft((current) =>
              rebaseDraftOnSaved(current, collectionDraft, merged),
            );
          }
          setCollectionDefaultsBaseline(merged ?? collectionDraft);
        }
      }
      if (failure === null && hasAliases) {
        const submittedAliases = filterAliasPreferencesToAliases(
          aliasDraft,
          pipelineAliases,
        );
        const aliasResult = await window.pipelines.saveModelAliasPreferences({
          pipelinePreferenceLocator: selectedPipelineLocator,
          preferences: submittedAliases,
          aliasIds: pipelineAliases.map((alias) => alias.id),
          basePreferences: aliasDefaultsBaseline,
        });
        if (!aliasResult.success || !aliasResult.data) {
          failure = aliasResult.error ?? 'Failed to save workflow defaults';
        } else if (aliasResult.data.ok === false) {
          failure = 'This workflow cannot save defaults locally.';
        } else if (!reseeded()) {
          const saved = aliasResult.data.preferences
            ? filterAliasPreferencesToAliases(
                aliasResult.data.preferences,
                pipelineAliases,
              )
            : submittedAliases;
          setAliasDraft((current) =>
            rebaseDraftOnSaved(current, aliasDraft, saved),
          );
          setAliasDefaultsBaseline(saved);
        }
      }
    } catch (err: unknown) {
      failure =
        err instanceof Error ? err.message : 'Failed to save workflow defaults';
    }
    setDefaultsSavesInFlight((count) => count - 1);
    if (reseeded()) return;
    setSaveDefaultsState(
      failure === null
        ? { status: 'saved' }
        : { status: 'error', message: failure },
    );
  }, [
    aliasDefaultsBaseline,
    aliasDraft,
    collectionDefaultsBaseline,
    collectionDraft,
    hasAliases,
    hasCollections,
    pipelineAliases,
    selectedPipelineLocator,
  ]);

  const collectionDefaultsDirty = useMemo(
    () => !arePreferencesEqual(collectionDraft, collectionDefaultsBaseline),
    [collectionDraft, collectionDefaultsBaseline],
  );

  const aliasDefaultsDirty = useMemo(
    () => !arePreferencesEqual(aliasDraft, aliasDefaultsBaseline),
    [aliasDraft, aliasDefaultsBaseline],
  );

  const watcherSupported =
    showTargetControls &&
    watcherRecipientGroups !== undefined &&
    watcherRecipientGroups.some((group) => group.options.length > 0);

  const defaultWatcherRecipient =
    useMemo<AppAdvisorWatcherDestination | null>(() => {
      if (!watcherRecipientGroups) return null;
      const allOptions = watcherRecipientGroups.flatMap(
        (group) => group.options,
      );
      const preferred = allOptions.find((option) => option.preferredDefault);
      if (preferred) return preferred.destination;
      const worktreeGroup = watcherRecipientGroups.find(
        (group) => group.key === 'worktree',
      );
      const firstWorktreeOption = worktreeGroup?.options[0];
      if (firstWorktreeOption) return firstWorktreeOption.destination;
      return allOptions[0]?.destination ?? null;
    }, [watcherRecipientGroups]);

  useEffect(() => {
    if (!onWatcherSelectionChange) return;
    if (watcherEnabled && watcherRecipient) {
      const trimmed = watcherFollowUp.trim();
      onWatcherSelectionChange({
        destination: watcherRecipient,
        ...(trimmed.length > 0 ? { followUpInstruction: trimmed } : {}),
      });
    } else {
      onWatcherSelectionChange(null);
    }
  }, [
    watcherEnabled,
    watcherRecipient,
    watcherFollowUp,
    onWatcherSelectionChange,
  ]);

  const buildCollectionContext =
    useCallback((): PipelinePluginCollectionRunContext => {
      return {
        preferences: collectionDraft,
        modelAliasPreferences: filterAliasPreferencesToAliases(
          aliasDraft,
          pipelineAliases,
        ),
        modelConfig: { fastMode },
        ...(selectedPipelineLocator
          ? { pipelinePreferenceLocator: selectedPipelineLocator }
          : {}),
      };
    }, [
      aliasDraft,
      collectionDraft,
      fastMode,
      pipelineAliases,
      selectedPipelineLocator,
    ]);

  const saveModelAliasPreferencesAfterRun = useCallback(
    async (
      preferences: Record<string, PipelineModelAliasPreference> | undefined,
      generation: number,
    ): Promise<void> => {
      if (!hasAliases || !selectedPipelineLocator) return;

      const filteredAliasDraft = filterAliasPreferencesToAliases(
        preferences ?? {},
        pipelineAliases,
      );
      const reseeded = (): boolean => generation !== defaultsGeneration.current;
      setDefaultsSavesInFlight((count) => count + 1);
      try {
        const aliasResult = await window.pipelines.saveModelAliasPreferences({
          pipelinePreferenceLocator: selectedPipelineLocator,
          preferences: filteredAliasDraft,
          aliasIds: pipelineAliases.map((alias) => alias.id),
          basePreferences: aliasDefaultsBaseline,
        });
        if (reseeded()) return;

        if (!aliasResult.success || !aliasResult.data) {
          setSaveDefaultsState({
            status: 'error',
            message: aliasResult.error ?? 'Failed to save workflow defaults',
          });
          return;
        }
        if (aliasResult.data.ok === false) {
          setSaveDefaultsState({
            status: 'error',
            message: 'This workflow cannot save defaults locally.',
          });
          return;
        }

        const saved = aliasResult.data.preferences
          ? filterAliasPreferencesToAliases(
              aliasResult.data.preferences,
              pipelineAliases,
            )
          : filteredAliasDraft;
        setAliasDraft((current) =>
          rebaseDraftOnSaved(current, filteredAliasDraft, saved),
        );
        setAliasDefaultsBaseline(saved);
        setSaveDefaultsState({ status: 'saved' });
      } catch (err: unknown) {
        if (reseeded()) return;
        setSaveDefaultsState({
          status: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Failed to save workflow defaults',
        });
      } finally {
        setDefaultsSavesInFlight((count) => count - 1);
      }
    },
    [
      aliasDefaultsBaseline,
      hasAliases,
      pipelineAliases,
      selectedPipelineLocator,
    ],
  );

  const handleSelectPipeline = (id: string): void => {
    selectionGeneration.current += 1;
    setSharedHydrating(null);
    setSharedHydrateError(null);
    setSelectedId(id);
    onClearError?.();
  };

  const settingsOff = isRunning || settingsLocked;

  const handleContinue = (): void => {
    if (!selectedPipeline || selectedPipelineError || settingsOff) return;
    if (packageReadinessLoading) return;
    if (!collectionReadyToRun || !aliasReadyToRun) return;
    if (!hasConfigurationStep && runContextBlocked) return;

    if (!hasConfigurationStep) {
      void onRun(
        selectedPipeline.info.id,
        selectedPipeline,
        undefined,
        selectedRepoId,
        buildCollectionContext(),
      );
      return;
    }

    if (hasInputs) {
      setInputValues(
        seedInitialInputValues(
          selectedInputDefs,
          selectedPipeline.info.id === initialPipelineId
            ? initialInputs
            : undefined,
          selectedBotInputs,
        ),
      );
      setInputErrors({});
    }
    setStep('configure');
  };

  const openedOnSettings = useRef(false);
  useEffect(() => {
    if (
      !startOnSettings ||
      openedOnSettings.current ||
      selectedPipeline?.info.id !== initialPipelineId
    )
      return;
    openedOnSettings.current = true;
    if (hasInputs) {
      setInputValues(
        seedInitialInputValues(
          selectedInputDefs,
          initialInputs,
          selectedBotInputs,
        ),
      );
      setInputErrors({});
    }
    setStep('configure');
  }, [
    hasInputs,
    initialInputs,
    initialPipelineId,
    selectedBotInputs,
    selectedInputDefs,
    selectedPipeline,
    startOnSettings,
  ]);

  const handleBack = (): void => {
    if (settingsOff) return;
    setStep('select');
    setInputValues({});
    setInputErrors({});
    onClearError?.();
  };

  const handleInputChange = (name: string, value: string): void => {
    setInputValues((prev) => ({ ...prev, [name]: value }));
    setInputErrors((prev) => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  };

  const handleSubmit = (): void => {
    if (!selectedPipeline) return;
    if (packageReadinessLoading) return;
    if (!collectionReadyToRun || !aliasReadyToRun) return;
    if (hasUnresolvedRequiredDefaults || aliasesBlocked) return;
    if (runContextBlocked) return;

    const errors = validateInputs(selectedInputDefs, inputValues);
    if (Object.keys(errors).length > 0) {
      setInputErrors(errors);
      return;
    }

    const payload = buildSubmitPayload(selectedInputDefs, inputValues);
    const collectionContext = buildCollectionContext();
    const generation = defaultsGeneration.current;
    void (async (): Promise<void> => {
      await onRun(
        selectedPipeline.info.id,
        selectedPipeline,
        payload,
        selectedRepoId,
        collectionContext,
      );
      if (saveModelDefaultsOnSubmit)
        await saveModelAliasPreferencesAfterRun(
          collectionContext.modelAliasPreferences,
          generation,
        );
    })();
  };

  const subtitle =
    step === 'select'
      ? labels.selectSubtitle
      : selectedPipeline
        ? `Configure inputs for ${selectedPipeline.info.name}`
        : '';

  const repoSelector =
    showRepoDropdown && showRepositoryChoice && repoChoices ? (
      <div data-testid="pipeline-trigger-modal-repo-select">
        <SharedFormField
          label="Working directory"
          id="pipeline-trigger-modal-repo"
        >
          <SelectField
            id="pipeline-trigger-modal-repo"
            value={selectedRepoId ?? ''}
            onChange={(e) => setSelectedRepoId(e.target.value)}
            options={repoChoices.map((choice) => ({
              value: choice.repoId,
              label: choice.repoName,
            }))}
            disabled={settingsOff}
          />
        </SharedFormField>
      </div>
    ) : null;

  return (
    <DialogModal
      inset="flush"
      onClose={isRunning ? (): void => {} : onClose}
      title={labels.title}
      subtitle={subtitle}
      maxWidth="2xl"
      closeOnBackdrop={!isRunning}
      closeButtonDisabled={isRunning}
      dataTestId="pipeline-trigger-modal"
      ownerDocument={ownerDocument}
    >
      <div
        className="flex-1 overflow-y-auto px-6 py-3"
        style={{ minHeight: 120 }}
        data-testid="pipeline-trigger-modal-body"
      >
        {step === 'select' && (
          <>
            {loadState.status === 'loading' && (
              <div className="flex items-center justify-center gap-2 py-8 text-s fg-secondary">
                <LoadingSpinner />
                <span>Loading workflows…</span>
              </div>
            )}

            {loadState.status === 'error' && (
              <ErrorState space="panel" message={loadState.message} />
            )}

            {loadState.status === 'loaded' &&
              loadState.pipelines.length === 0 &&
              loadState.curated.length === 0 &&
              !cloudReady && (
                <div className="py-8 text-center text-s fg-secondary">
                  {labels.emptyMessage}
                </div>
              )}

            {loadState.status === 'loaded' &&
              (loadState.pipelines.length > 0 ||
                loadState.curated.length > 0 ||
                cloudReady) && (
                <Stack gap="item">
                  {repoSelector}

                  <Stack gap="item">
                    <Stack gap="inline">
                      <SearchField
                        className=""
                        value={searchQuery}
                        onValueChange={setSearchQuery}
                        aria-label="Search workflows"
                        placeholder="Search workflows…"
                        autoFocus
                      />

                      {sourceFilterOptions.length > 0 && (
                        <div className="flex">
                          <SegmentedControl
                            label="Workflow source"
                            width="content"
                            value={sourceFilter}
                            onChange={setSourceFilter}
                            options={sourceFilterOptions.map((filter) => ({
                              value: filter,
                              label:
                                filter === 'all'
                                  ? 'All'
                                  : pipelineOriginLabel(filter),
                            }))}
                          />
                        </div>
                      )}

                      {sourceFilter === 'shared' ? (
                        <SharedPipelineSelector
                          state={triggerScopedSharedList}
                          rows={scopedSharedRows}
                          onSelect={handleSelectShared}
                          onScroll={handleListScroll}
                          onOpenAccountSettings={() =>
                            openCloudAccountSettings()
                          }
                          selectedId={selectedId}
                          hydrating={sharedHydrating}
                          hydrateError={sharedHydrateError}
                          containerRef={sharedListContainerRef}
                        />
                      ) : (
                        <Stack
                          gap="inline"
                          data-testid="pipeline-trigger-modal-selector"
                        >
                          {scopedRows.length === 0 &&
                          !sharedHasPendingOrRows ? (
                            <div className="py-6 text-center text-s fg-secondary">
                              {hiddenOnlyByScope
                                ? NO_PIPELINES_FOR_CONTEXT_MESSAGE
                                : 'No workflows match your search'}
                            </div>
                          ) : (
                            <div
                              ref={sharedListContainerRef}
                              onScroll={handleListScroll}
                              className="flex flex-col max-h-72 overflow-y-auto gap-1 [&>*]:shrink-0"
                            >
                              {scopedRows.map((row) => {
                                const isSelected = row.info.id === selectedId;
                                const isHydrating =
                                  row.kind !== 'local' &&
                                  sharedHydrating === row.info.id;
                                const onClick = (): void => {
                                  if (row.kind === 'local') {
                                    handleSelectPipeline(row.info.id);
                                    return;
                                  }
                                  if (row.kind === 'curated') {
                                    void handleSelectCurated(row.info);
                                    return;
                                  }
                                  void handleSelectShared(
                                    row.remoteId,
                                    row.info.id,
                                  );
                                };
                                return (
                                  <Tooltip
                                    whenClipped="[data-list-row-description]"
                                    key={row.info.id}
                                    label={row.info.description}
                                    replayBlock
                                    disabled={!row.info.description}
                                    className="w-full"
                                    allowShrink
                                  >
                                    <ListRow
                                      key={row.info.id}
                                      disabled={isHydrating}
                                      selected={isSelected}
                                      aria-current={
                                        isSelected ? 'true' : undefined
                                      }
                                      onClick={onClick}
                                      icon={
                                        <PipelineGlyph icon={row.info.icon} />
                                      }
                                      description={
                                        row.info.description ? (
                                          <span>{row.info.description}</span>
                                        ) : undefined
                                      }
                                      trailing={
                                        <span className="inline-flex items-center gap-2">
                                          {row.info.source === 'shared' ? (
                                            <PipelineShareLabel
                                              shareScope={row.info.shareScope}
                                              owner={row.info.owner}
                                            />
                                          ) : (
                                            <PipelineSourceLabel
                                              audience={
                                                row.info.remote?.shareScope
                                              }
                                            >
                                              {pipelineOriginLabel(
                                                row.info.source,
                                              )}
                                            </PipelineSourceLabel>
                                          )}
                                          {isHydrating && <LoadingSpinner />}
                                        </span>
                                      }
                                    >
                                      {row.info.name}
                                    </ListRow>
                                  </Tooltip>
                                );
                              })}
                              {shouldIncludeSharedRows(sourceFilter) &&
                                sharedHasPendingOrRows &&
                                scopedRows.length === 0 && (
                                  <div className="py-6 text-center text-s fg-secondary">
                                    Loading shared workflows…
                                  </div>
                                )}
                              {shouldIncludeSharedRows(sourceFilter) &&
                                scopedRows.length > 0 &&
                                anySharedLoadingMore && (
                                  <div className="py-2 text-center text-xs fg-secondary">
                                    Loading more…
                                  </div>
                                )}
                            </div>
                          )}
                          <ErrorBanner
                            errorSource="pipeline-trigger-modal-shared-hydrate"
                            className=""
                            error={sharedHydrateError}
                          />
                        </Stack>
                      )}
                    </Stack>
                    {selectedPipeline && selectedPipelineError && (
                      <ErrorBanner
                        errorSource="pipeline-trigger-modal-selection-error"
                        className=""
                        error={`This workflow can’t run: ${selectedPipelineError}`}
                        testId="pipeline-trigger-modal-selection-error"
                      />
                    )}
                  </Stack>
                </Stack>
              )}
          </>
        )}

        {step === 'configure' && selectedPipeline && (
          <Stack gap="group">
            {runsOnThisComputer && (
              <CapabilityPackageReadiness
                readiness={packageReadiness}
                definitionOnly={
                  selectedPipeline.info.source === 'shared' &&
                  selectedPipeline.info.distributionMode !== 'package'
                }
              />
            )}
            <Button
              variant="ghost"
              size="compact"
              onClick={handleBack}
              disabled={settingsOff}
              className="self-start"
            >
              <AppCatalogChevronLeftMediumIcon size="sm" />
              Back to workflow list
            </Button>

            {repoSelector}

            <Surface variant="subtle" className="">
              <div className="flex items-center gap-3 px-3 py-2.5">
                <PipelineGlyph icon={selectedPipeline.info.icon} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-s font-medium fg-primary">
                    {selectedPipeline.info.name}
                  </div>
                  {selectedPipeline.info.description && (
                    <Tooltip
                      whenClipped
                      label={selectedPipeline.info.description}
                      replayBlock
                      disabled={!selectedPipeline.info.description}
                      className="min-w-0 max-w-full"
                      allowShrink
                    >
                      <span
                        tabIndex={0}
                        className="block truncate text-xs fg-secondary"
                      >
                        {selectedPipeline.info.description}
                      </span>
                    </Tooltip>
                  )}
                </div>
              </div>
            </Surface>

            {runContext?.fields ? <div>{runContext.fields}</div> : null}

            {(hasInputs || hasAliases || hasCollections) && (
              <Stack gap="item">
                <Stack gap="group">
                  {hasInputs && (
                    <Stack
                      gap="group"
                      data-testid="pipeline-trigger-modal-inputs"
                    >
                      {Object.entries(selectedInputDefs).map(([name, def]) =>
                        selectedBotInputs.has(name) ? (
                          <PipelineTriggerBotInputField
                            key={name}
                            name={name}
                            value={inputValues[name] ?? ''}
                            onChange={handleInputChange}
                            disabled={settingsOff}
                          />
                        ) : (
                          <InputField
                            key={name}
                            name={name}
                            def={def}
                            value={inputValues[name] ?? ''}
                            error={inputErrors[name]}
                            onChange={handleInputChange}
                            disabled={settingsOff}
                            projectKind={
                              selectedInputPickers[name]?.projectKind
                            }
                            taskPlace={selectedInputPickers[name]?.taskPlace}
                            placeValue={placeValue}
                            projectPickerAllowed={runsOnThisComputer}
                          />
                        ),
                      )}
                    </Stack>
                  )}
                  {hasAliases && (
                    <div>
                      <PipelineModelAliasesSection
                        aliases={pipelineAliases}
                        preferences={aliasDraft}
                        pluginCollections={
                          selectedPipeline.content.plugin_collections ?? []
                        }
                        onPreferenceChange={handleAliasPreferenceChange}
                      />
                    </div>
                  )}

                  {hasCollections && (
                    <div className="flex flex-col gap-2">
                      <ErrorBanner
                        errorSource="pipeline-trigger-modal-collection"
                        className=""
                        error={collectionError}
                      />
                      <PipelinePluginCollectionsSection
                        pipeline={selectedPipeline.content}
                        previewItems={collectionPreview}
                        preferences={collectionDraft}
                        onPreferencesChange={handleCollectionPreferenceChange}
                      />
                    </div>
                  )}
                </Stack>
                {(hasCollections || hasAliases) && !collectionError && (
                  <div className="flex items-center gap-3">
                    <Tooltip
                      label="Change a selection to enable saving it as the default."
                      suppressed={collectionDefaultsDirty || aliasDefaultsDirty}
                    >
                      <Button
                        size="compact"
                        onClick={handleSaveDefaults}
                        disabled={
                          !canSaveDefaults ||
                          !(collectionDefaultsDirty || aliasDefaultsDirty) ||
                          collectionResolving
                        }
                        data-testid="pipeline-trigger-modal-save-defaults"
                      >
                        {saveDefaultsState.status === 'saving'
                          ? 'Saving…'
                          : hasCollections
                            ? 'Save plugin selections as defaults'
                            : 'Save model aliases as defaults'}
                      </Button>
                    </Tooltip>
                    {saveDefaultsState.status === 'saved' && (
                      <span
                        className="text-xs fg-success-strong"
                        data-testid="pipeline-trigger-modal-save-defaults-success"
                      >
                        {SAVE_DEFAULTS_SUCCESS_MESSAGE}
                      </span>
                    )}
                    {saveDefaultsState.status === 'error' && (
                      <ErrorBanner
                        errorSource="pipeline-trigger-modal-save-defaults"
                        className=""
                        error={saveDefaultsState.message}
                      />
                    )}
                  </div>
                )}
              </Stack>
            )}
            {runsOnThisComputer && (
              <Tooltip label="Fast mode consumes 2x usage." className="w-full">
                <ChoiceField
                  checked={fastMode}
                  onChange={(event) => setFastMode(event.target.checked)}
                  disabled={settingsOff}
                  label="Fast mode"
                  description="Runs supported model providers in fast mode."
                />
              </Tooltip>
            )}
          </Stack>
        )}
      </div>

      <Surface
        variant="section"
        boundary="top"
        padding="dialog-footer"
        gap="inline"
      >
        {step === 'configure' && (
          <ErrorBanner
            errorSource="pipeline-trigger-modal-selected"
            className=""
            error={selectedPipelineError}
          />
        )}
        {step === 'configure' &&
          selectedPipeline &&
          reviewApprovalInputs !== undefined &&
          reviewApprovalInputs.length > 0 &&
          pipelineDefinitionPublishesReview(selectedPipeline.content) && (
            <ReviewApprovalLaunchNotice
              inputs={reviewApprovalInputs}
              brandName={brandText.appName}
            />
          )}
        {selectedPipeline && runContextBlockedReason && (
          <div
            className="text-xs fg-tertiary"
            data-testid="pipeline-trigger-modal-run-blocked"
          >
            {runContextBlockedReason}
          </div>
        )}
        {step === 'configure' &&
          hasCollections &&
          hasUnresolvedRequiredDefaults && (
            <Notice
              intent="attention"
              data-testid="pipeline-trigger-modal-required-blocking"
            >
              {UNRESOLVED_REQUIRED_BLOCKING_MESSAGE}
            </Notice>
          )}
        {step === 'configure' &&
        hasCollections &&
        !hasUnresolvedRequiredDefaults &&
        collectionValidation?.messages?.length ? (
          <ul className="flex flex-col text-xs gap-0.5">
            {collectionValidation.messages.map((m, idx) =>
              m.severity === 'error' ? (
                <li key={`validation-${idx}`}>
                  <FieldError id={`pipeline-trigger-validation-${idx}`}>
                    {m.text}
                  </FieldError>
                </li>
              ) : (
                <li key={`validation-${idx}`} className="fg-warning">
                  {m.text}
                </li>
              ),
            )}
          </ul>
        ) : null}
        {step === 'configure' && hasAliases && aliasesBlocked && (
          <Notice
            intent="attention"
            data-testid="pipeline-trigger-modal-alias-blocking"
          >
            Configure every required model alias before running this workflow.
          </Notice>
        )}
        {localSetupBlocked && (
          <Notice
            intent="attention"
            data-testid="pipeline-trigger-modal-setup-blocking"
          >
            Complete the required setup above before running this workflow.
          </Notice>
        )}
        <ErrorBanner
          errorSource="pipeline-trigger-modal-run"
          className=""
          error={runError}
          errorRecordingDisabled={runErrorRecorded}
        />
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {watcherSupported && watcherRecipientGroups && (
              <>
                <Tooltip
                  label="Notify a chat"
                  description={
                    watcherEnabled
                      ? 'Pick a chat to notify when this workflow completes.'
                      : 'Notify a chat when this workflow completes.'
                  }
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    role="switch"
                    aria-checked={watcherEnabled}
                    aria-label="Notify a chat when this workflow completes"
                    onClick={(): void => {
                      setWatcherEnabled((prev) => {
                        const next = !prev;
                        if (
                          next &&
                          !watcherRecipient &&
                          defaultWatcherRecipient
                        ) {
                          setWatcherRecipient(defaultWatcherRecipient);
                        }
                        return next;
                      });
                    }}
                    data-testid="pipeline-trigger-modal-watcher-toggle"
                    data-active={watcherEnabled ? 'true' : 'false'}
                  >
                    <WatcherEyeIcon size="sm" aria-hidden="true" />
                  </Button>
                </Tooltip>
                {watcherEnabled && (
                  <WatcherRecipientPicker
                    groups={watcherRecipientGroups}
                    value={watcherRecipient}
                    onChange={setWatcherRecipient}
                    placement="top"
                    dataTestId="pipeline-trigger-modal-watcher-recipient"
                  />
                )}
                {watcherEnabled && watcherRecipient && (
                  <WatcherFollowUpButton
                    value={watcherFollowUp}
                    onChange={setWatcherFollowUp}
                    placement="top"
                    dataTestId="pipeline-trigger-modal-watcher-followup"
                  />
                )}
              </>
            )}
          </div>
          <DialogActionFooter padding="none" separated={false}>
            {leadingAction}
            <Button
              size="compact"
              onClick={onClose}
              disabled={isRunning}
              data-testid="pipeline-trigger-modal-cancel"
            >
              Cancel
            </Button>

            {step === 'select' && (
              <Button
                variant={hasConfigurationStep ? 'primary' : 'secondary'}
                size="compact"
                disabled={
                  !selectedPipeline ||
                  Boolean(selectedPipelineError) ||
                  settingsLocked ||
                  packageReadinessLoading ||
                  !collectionReadyToRun ||
                  !aliasReadyToRun ||
                  (!hasConfigurationStep && runContextBlocked)
                }
                onClick={handleContinue}
                loading={isRunning}
                loadingLabel={runLoadingLabel}
                data-testid="pipeline-trigger-modal-run"
              >
                {hasConfigurationStep ? 'Continue' : runLabel}
              </Button>
            )}

            {step === 'configure' && (
              <Button
                variant="primary"
                size="compact"
                disabled={
                  !selectedPipeline ||
                  Boolean(selectedPipelineError) ||
                  settingsLocked ||
                  packageReadinessLoading ||
                  !collectionReadyToRun ||
                  !aliasReadyToRun ||
                  hasUnresolvedRequiredDefaults ||
                  aliasesBlocked ||
                  localSetupBlocked ||
                  runContextBlocked
                }
                onClick={handleSubmit}
                loading={isRunning}
                loadingLabel={runLoadingLabel}
                data-testid="pipeline-trigger-modal-run"
              >
                {runLabel}
              </Button>
            )}
          </DialogActionFooter>
        </div>
      </Surface>
    </DialogModal>
  );
}
