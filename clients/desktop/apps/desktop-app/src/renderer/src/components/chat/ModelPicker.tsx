import {
  acquireModelRecoveryLease,
  supersedeModelRecovery,
  type ModelRecoveryLease,
  type ModelRecoveryTarget,
  type ModelRecoveryFreshness,
} from '@/lib/modelRecoveryLease';
import {
  isAntigravityHarnessReleased,
  useAntigravityHostSupport,
} from '@/lib/antigravity-settings';
import { useOpenCodeChatAvailable } from '@/hooks/useOpenCodeChatAvailable';
import { useOpenCodeModels } from '@/hooks/useOpenCodeModels';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { openAccountOrganizationPage } from '@/lib/navigation/settings-destinations';
import { useCopilotChatAvailable } from '@/hooks/useCopilotChatAvailable';
import { useCopilotMenuRepair } from '@/hooks/useCopilotMenuRepair';
import { useCopilotModels } from '@/hooks/useCopilotModels';
import { useCopilotRefusal } from '@/hooks/useCopilotRefusal';
import { brandText } from '@/lib/brand';
import { registerChatHarnessAction } from '@/lib/chat-harness-actions';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useCursorModels } from '@/hooks/useCursorModels';
import { useCursorChatAvailable } from '@/hooks/useCursorChatAvailable';
import {
  antigravityPickerEntry,
  useUnsupportedManagedHarnesses,
} from '@/hooks/useUnsupportedManagedHarnesses';
import {
  useCallback,
  useId,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
} from 'react';
import type {
  AgentProviderType,
  AiCreditsRoutingMode,
  AiCreditsScopeRequest,
  ChatModel,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  AGENT_MODELS,
  AI_GATEWAY_MODELS,
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  getAgentModelAvailability,
  getChatHarnessOptions,
  getExecutionHarnessForModel,
  getGatewayModelEntry,
  getModelDisplayName,
  isOllamaModel,
  getCanonicalPickerModel,
  getModelPickerMappings,
  isCopilotModel,
  isOpenCodeModel,
  resolveDefaultChatModel,
  getModelSource,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  getAgentModelSelectionId,
  isAgentModel,
  isInheritingAgentModel,
  pinInheritingAgentModel,
  isCursorModel,
  resolveAgentModelDefinition,
  resolveKnownModel,
} from '@canopy/desktop-shared/types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  isCreditsRoutableNativeModel,
  unbillableBuiltInProvider,
} from '@canopy/desktop-shared/lib/default-model-lane';
import { buildModelCatalogOption } from '@canopy/desktop-shared/lib/model-catalog-projection';
import { getModelFamilyMetadata } from '@canopy/desktop-shared/model-config';
import {
  AI_CREDITS_PURCHASE_LABEL,
  COMPOSER_MODEL_PICKER_LAYOUT,
  connectProviderLabel,
  ModelPickerMenu,
  MODEL_PICKER_AUTO_REASONS,
  managedOpenCodeAutoUnavailableReason,
  MODEL_PICKER_ROW_CUE_COPY,
  modelLibraryRowLock,
  Menu,
  MenuItem,
  ChatComposerToolbarChip,
  type ModelCatalog,
  type ModelCatalogOption,
  type ModelPickerAutoOption,
  type ModelPickerGatewayTab,
  type ModelPickerMenuControls,
  type ModelPickerOptionState,
  type ModelPickerMenuProps,
  type ModelPickerSelectionContext,
  type ModelPickerSelectionDisposition,
  type ModelRowLock,
  CompactToggleIndicator,
  preferredGatewayTabId,
  modelPickerHarnessSetupReason,
  modelPickerPlatformName,
  type ModelPickerManagedHarness,
} from '@canopy/ui-shared';
import {
  resolveAiGatewayPreset,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import {
  pickerRowHarness,
  resolveModelRowGate,
  type LockedProviderBehavior,
  isGuestAllowedSelection,
  type ModelRecovery,
  type VisibleModelRowGate,
} from '@/lib/modelPickerRowGate';
import { resolveDesktopModelRowCue } from '@/lib/modelPickerRowCue';
import {
  resolveModelLibraryLock,
  type LockedModelLibraryAccess,
} from '@/lib/modelLibraryAccess';
import { guestModelGateTitle, guestModelGateToast } from '@/lib/guest-cta-copy';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import { useWorkModelLibraryAccess } from '@/hooks/useModelLibraryAccess';
import { useComposerWorkIsPersonal } from '@/hooks/useComposerAiCreditsBalance';
import {
  useUnlockModelsAction,
  type UnlockModelsResult,
} from '@/lib/openBillingPage';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import {
  getRendererBillingLaneAvailability,
  getRendererBillingLaneFactsVersion,
  getRendererCodexAccountModelsKey,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import { personalGatewayRouteFor } from '@/stores/chat/defaults';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePersonalModelGateway } from '@/hooks/useOrgModelGateway';
import { useGatewayKeyStatus } from '@/hooks/useGatewayKeyStatus';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { getProviderLabel } from '@/lib/providerLabels';
import type { ProviderAvailability } from '@/hooks/useProviderAvailability';
import { HoverCard } from '@canopy/ui-shared/components';
import type {
  AiCreditsDuration,
  BillingFramework,
  ChatBillingResolution,
} from '@/lib/chatBillingFramework';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { GetAiCreditsCta } from './GetAiCreditsCta';
import { BrandLogo } from '@/components/BrandLogo';
import { DEFAULT_MODEL_PICKER_FAVORITES } from '@/lib/model-picker-default-favorites';
import { modelGatewayCredentialTarget } from '@/lib/model-gateway-credential-target';
import {
  resolveGuestModelFallback,
  revalidateGuestModelFallback,
  type GuestModelFallback,
} from '@/lib/guestModelFallback';
import {
  ModelRecoveryModal,
  type GuestFallbackOutcome,
  type ModelCommitOutcome,
  type PendingModelRecovery,
} from './ModelRecoveryModal';
import { Button, Divider } from '@canopy/ui-shared/components';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import { orgGatewayVendor } from '@canopy/protocol/model-gateway/vendor';

export type { LockedProviderBehavior };

interface ModelRow {
  readonly model: ChatModel;
  readonly runtimeModel: ChatModel;
  readonly selectionModel?: ChatModel;
  readonly provider: AgentProviderType;
  readonly gate: VisibleModelRowGate;
}

interface ModelRowGroup {
  readonly key: string;
  readonly rows: readonly ModelRow[];
}

interface ModelPickerBillingProps {
  value: BillingFramework | undefined;
  onChange: (framework: BillingFramework) => void;
  allowUnverifiedSubscription?: boolean;
  disabled?: boolean;
  lockedReason?: string;
  lockKind?: ChatBillingResolution['lockKind'];
  provider: AgentProviderType;
  duration?: AiCreditsDuration;
}

interface BaseModelPickerProps {
  triggerControlProps?: ModelPickerMenuProps['triggerControlProps'];
  ownerDocument?: Document;
  lockedProvider?: AgentProviderType;
  lockedProviderBehavior?: LockedProviderBehavior;
  lockedProviderReason?: string;
  lockedHarness?: ModelHarness;
  leftoverHarness?: ModelHarness;
  repairPending?: boolean;
  executionHarness?: ModelHarness;
  executionHarnessExplicitlyChosen?: boolean;
  hideLabel?: boolean;
  disabled?: boolean;
  openSignal?: number;
  externalTriggerRef?: RefObject<HTMLElement | null>;
  onRestoreFocus?: () => void;
  capsule?: boolean;
  browserLayout?: 'harnesses';
  menuAlignOffset?: number;
  menuAlignRef?: RefObject<HTMLElement | null>;
  menuAlignEdge?: 'left' | 'right';
  allowTriggerShrink?: boolean;
  foldTriggerIconWhenTight?: boolean;
  foldTriggerIconOnTruncate?: boolean;
  hideTriggerChevron?: boolean;
  hideAgents?: boolean;
  workspaceDefaultLabel?: string;
  inheritedDefaultModel?: ChatModel;
  placeholderLabel?: string;
  triggerTooltip?: string | null;
  localModelUnavailableReason?: string;
  providerAvailability?: ProviderAvailability;
  aiCreditsRoutingMode?: AiCreditsRoutingMode | null;
  onStartNewChat?: (
    model: ChatModel,
    billingFramework?: BillingFramework,
  ) => void;
  recoveryChatKey?: string;
  recoveryTarget?: ModelRecoveryTarget;
  aiCreditsScope?: AiCreditsScopeRequest;
  allowCursor?: boolean;
  allowAntigravity?: boolean;
  allowCopilot?: boolean;
  allowOpenCode?: boolean;
  onRecoveryCommit?: (
    model: ChatModel,
    billingFramework?: BillingFramework,
    executionHarness?: ModelHarness,
    isStillWanted?: ModelRecoveryFreshness,
    retainContinuation?: () => () => void,
  ) => Promise<boolean>;
  billing?: ModelPickerBillingProps;
  auto?: {
    readonly selected: boolean;
    readonly onSelect: () => void;
    readonly unavailableReason?: string;
    readonly unavailableAction?: () => void;
    readonly hideWhenUnavailable?: boolean;
  };
}

interface RequiredModelPickerProps extends BaseModelPickerProps {
  currentModel: ChatModel;
  onModelChange: (
    model: ChatModel,
    billingFramework?: BillingFramework,
    executionHarness?: ModelHarness,
  ) => void;
  allowWorkspaceDefault?: false;
}

interface OptionalModelPickerProps extends BaseModelPickerProps {
  currentModel: ChatModel | undefined;
  onModelChange: (
    model: ChatModel | undefined,
    billingFramework?: BillingFramework,
    executionHarness?: ModelHarness,
  ) => void;
  allowWorkspaceDefault: true;
}

type ModelPickerProps = RequiredModelPickerProps | OptionalModelPickerProps;

const WORKSPACE_DEFAULT_LABEL = 'Project default';

function libraryRowLock(recovery: ModelRecovery): ModelRowLock | undefined {
  return modelLibraryRowLock(
    recovery.kind === 'needs-purchase'
      ? 'needs_purchase'
      : recovery.kind === 'needs-account'
        ? (recovery.access ?? 'needs_sign_in')
        : undefined,
  );
}

function libraryRecoveryFor(access: LockedModelLibraryAccess): ModelRecovery {
  return access === 'needs_purchase'
    ? { kind: 'needs-purchase' }
    : { kind: 'needs-account', access };
}

const LOCKED_COMMIT_FALLBACK_REASON = 'We couldn’t switch models on that chat.';

function guestFallbackUnavailableReason(label: string): string {
  return `${label} isn’t available right now. Log in, or pick another model.`;
}

function orgGatewayOrganizationId(model: ChatModel): string | undefined {
  const entry = getGatewayModelEntry(model);
  return entry?.origin === 'org-gateway' ? entry.organizationId : undefined;
}

function orgVendorKey(organizationId: string): string {
  return orgGatewayVendor(organizationId);
}

function toModelHarness(value: string | undefined): ModelHarness | undefined {
  return value === 'claude' ||
    value === 'codex' ||
    value === 'antigravity' ||
    value === 'cursor' ||
    value === 'copilot' ||
    value === 'opencode'
    ? value
    : undefined;
}

function rowToCatalogOption(row: ModelRow): ModelCatalogOption {
  const identity: ModelCatalogOption = buildModelCatalogOption(row.model, {
    provider: row.provider,
  }) ?? {
    id: row.model,
    label: getModelDisplayName(row.model),
    provider: row.provider,
    kind: 'model',
    available: true,
  };
  if (row.runtimeModel === row.model) return identity;
  const runtime = buildModelCatalogOption(row.runtimeModel, {
    provider: row.provider,
  });
  if (row.selectionModel !== undefined && runtime) {
    return { ...runtime, id: identity.id };
  }
  return {
    ...identity,
    provider: row.provider,
    harness: runtime?.harness,
    contextWindow: runtime?.contextWindow ?? identity.contextWindow,
    supportedThinkingLevels: runtime?.supportedThinkingLevels ?? [],
    thinkingLevels: runtime?.thinkingLevels ?? [],
  };
}

function orgRowToCatalogOption(
  row: ModelRow,
  organizationId: string,
): ModelCatalogOption {
  const route = getGatewayModelEntry(row.model);
  return {
    ...rowToCatalogOption(row),
    vendor: orgVendorKey(organizationId),
    extraChargeOnly: false,
    extraChargeMessage: undefined,
    ...(route?.aiGatewayId ? { aiGatewayId: route.aiGatewayId } : {}),
    ...(route?.defaultAiGateway === false ? { defaultAiGateway: false } : {}),
  };
}

const RETIRED_MODEL_LABEL = 'Model no longer available';

function organizationEmptyCatalog(
  organizationName: string | undefined,
  policyOrganizationId: string | null,
): {
  title: string;
  subtitle: string;
  action?: { label: string; onClick: () => void; testId: string };
} {
  const title = `${organizationName ?? 'Your organization'} turned off all models`;
  if (policyOrganizationId === null) {
    return { title, subtitle: 'Ask your admin to turn one on' };
  }
  return {
    title,
    subtitle: 'Turn one on in the organization model policy',
    action: {
      label: 'Manage model policy',
      testId: 'model-catalog-empty-manage-policy',
      onClick: (): void => {
        openAccountOrganizationPage({
          scope: 'organization',
          organizationId: policyOrganizationId,
          page: 'settings',
          subtab: 'policies',
        });
      },
    },
  };
}

function organizationGatewayEmptyCatalog(
  organizationName: string | undefined,
): { title: string; subtitle: string } {
  return {
    title: `${organizationName ?? 'Your organization'} hasn't added any models yet`,
    subtitle: 'Ask your admin to add one',
  };
}

export function ModelPicker(props: ModelPickerProps): JSX.Element {
  return <ConcreteModelPicker {...props} />;
}

interface RecoveryEpisode {
  readonly pending: PendingModelRecovery;
  readonly selectionModel: ChatModel;
  readonly epoch: number;
  readonly chatKey: string | undefined;
  readonly scope: AiCreditsScopeRequest | undefined;
  readonly lease: ModelRecoveryLease;
  readonly isCurrent: ModelRecoveryFreshness;
  readonly retainSelection: () => void;
  readonly retainContinuation: () => () => void;
  readonly complete: () => void;
  readonly isAdmitted: () => boolean;
  readonly dismiss: () => void;
  readonly changeModel: (model: ChatModel) => void;
  readonly commit: ((model: ChatModel) => Promise<boolean>) | undefined;
  readonly changeBilling: ModelPickerBillingProps['onChange'] | undefined;
  readonly startNewChat: ModelPickerProps['onStartNewChat'];
  readonly selectedBilling: BillingFramework | undefined;
  readonly fallbackBindings: Pick<
    ModelPickerProps,
    'onModelChange' | 'onRecoveryCommit'
  >;
}

function ConcreteModelPicker(props: ModelPickerProps): JSX.Element {
  const {
    currentModel,
    lockedProvider,
    lockedProviderBehavior = 'disabled',
    lockedProviderReason,
    lockedHarness,
    leftoverHarness,
    executionHarness,
    executionHarnessExplicitlyChosen,
    hideLabel = false,
    disabled = false,
    capsule = false,
    menuAlignOffset,
    menuAlignRef,
    menuAlignEdge,
    allowTriggerShrink,
    foldTriggerIconWhenTight,
    foldTriggerIconOnTruncate,
    hideTriggerChevron,
    hideAgents = false,
    inheritedDefaultModel,
    placeholderLabel,
    triggerTooltip,
    providerAvailability,
    aiCreditsRoutingMode,
    billing,
    browserLayout,
    openSignal,
    externalTriggerRef,
    onRestoreFocus,
    onStartNewChat,
    recoveryChatKey,
    onRecoveryCommit,
    ownerDocument,
    auto,
    aiCreditsScope,
  } = props;
  const antigravityReleased = useFeatureFlagsStore(
    isAntigravityHarnessReleased,
  );
  const opencodeAvailable = useOpenCodeChatAvailable(
    props.allowOpenCode === true,
  );
  const copilotAvailable = useCopilotChatAvailable(props.allowCopilot === true);
  const cursorAvailable = useCursorChatAvailable(props.allowCursor === true);
  const separateVendorTabs = browserLayout === 'harnesses';
  const showBillingFooter =
    billing !== undefined &&
    (!separateVendorTabs ||
      (billing.duration !== undefined &&
        billing.value === 'ai-credits' &&
        billing.disabled !== true));
  const showBillingSignIn =
    billing?.disabled === true &&
    (billing.lockKind === 'no-native-login' ||
      billing.lockKind === 'no-billing-source') &&
    (billing.provider === 'claude' || billing.provider === 'codex');
  const isGuest = useIsGuestCredential();
  const libraryAccess = useWorkModelLibraryAccess(
    aiCreditsScope,
    providerAvailability !== undefined,
  );
  const viewerLibraryLock =
    providerAvailability === undefined
      ? undefined
      : resolveModelLibraryLock(isGuest, libraryAccess);
  const libraryLabelAccess = useComposerWorkIsPersonal(
    aiCreditsScope?.kind === 'work' ? aiCreditsScope.projectId : undefined,
  )
    ? libraryAccess
    : undefined;
  const rowGateAvailability = useMemo<ProviderAvailability | undefined>(() => {
    if (
      !providerAvailability ||
      billing?.value !== 'subscription' ||
      billing.allowUnverifiedSubscription !== true ||
      (billing.provider !== 'claude' && billing.provider !== 'codex')
    ) {
      return providerAvailability;
    }
    return {
      ...providerAvailability,
      [billing.provider]: {
        ...providerAvailability[billing.provider],
        nativeAuth: true,
      },
    };
  }, [
    providerAvailability,
    billing?.value,
    billing?.provider,
    billing?.allowUnverifiedSubscription,
  ]);
  const [cursorMenuOpen, setCursorMenuOpen] = useState(false);
  const [harnessMenuOpen, setHarnessMenuOpen] = useState(false);
  const harnessButtonRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const harnessPickerId = useId();
  const allowWorkspaceDefault = props.allowWorkspaceDefault === true;
  const harnessAssignments = useModelCatalogStore(
    (state) => state.harnessAssignments,
  );
  const [billingLoginProvider, setBillingLoginProvider] = useState<
    'claude' | 'codex' | null
  >(null);
  const [recoveryEpisode, setRecoveryEpisode] =
    useState<RecoveryEpisode | null>(null);
  const episodeRef = useRef<RecoveryEpisode | null>(null);
  const recoveryEpochRef = useRef(0);
  const ownedLeasesRef = useRef(new Set<ModelRecoveryLease>());
  const ownedEpisodesRef = useRef(new Set<RecoveryEpisode>());
  const creditsEpisodeRef = useRef<RecoveryEpisode | null>(null);
  const localRecoveryKey = useId();
  const recoveryTargetKey = props.recoveryTarget?.key ?? localRecoveryKey;
  const pendingRecovery = recoveryEpisode?.pending ?? null;
  const pendingRecoveryAction = pendingRecovery?.intent ?? 'select-model';
  const recoveryAttempt = recoveryEpisode?.epoch ?? 0;
  const recoveryAiCreditsScope = recoveryEpisode?.scope;
  const recoveryChatKeyRef = useRef<string | undefined>(undefined);
  const beginSelectionCommand = useCallback((): void => {
    supersedeModelRecovery(recoveryTargetKey);
    for (const lease of ownedLeasesRef.current) {
      if (!lease.isCurrent()) ownedLeasesRef.current.delete(lease);
    }
    recoveryEpochRef.current += 1;
    episodeRef.current = null;
    setRecoveryEpisode(null);
  }, [recoveryTargetKey]);
  const modelPolicy = useModelCatalogStore((s) => s.policy);
  const modelGatewayEnforced = useModelCatalogStore(
    (s) => s.modelGatewayEnforced,
  );
  const personalGateway = usePersonalModelGateway();
  const personalGatewayKey = useGatewayKeyStatus(
    personalGateway?.organizationId ?? null,
    personalGateway?.baseUrl ?? null,
  );
  const personalOwner = useModelCatalogStore(
    (s) => s.activeOwner?.kind === 'personal',
  );
  const activeOrganizationName = useModelCatalogStore(
    (s) => s.activeOrganizationName,
  );
  const policyOrganizationId = useModelCatalogStore((s) =>
    s.activeOwner?.kind === 'organization'
      ? s.activeOwner.organizationId
      : null,
  );
  const managedPolicyOrganizationId = useWorkspaceContextStore((s) => {
    if (policyOrganizationId === null) return null;
    const membership = s.state.organizations.find(
      (organization) =>
        organization.id.toLowerCase() === policyOrganizationId.toLowerCase(),
    );
    return membership?.role === 'OWNER' || membership?.role === 'ADMIN'
      ? membership.id
      : null;
  });
  const catalogSnapshot = useModelCatalogStore((s) => s.snapshot);
  const codexAccountModelsKey = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererCodexAccountModelsKey,
    getRendererCodexAccountModelsKey,
  );
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const gatewayCatalogStatus = useModelCatalogStore(
    (s) => s.aiGatewayCatalogStatus,
  );
  const cursorCatalog = useCursorModels(
    cursorAvailable && !modelGatewayEnforced,
    cursorMenuOpen,
  );
  const cursorSelectable = cursorAvailable && !cursorCatalog.signInRequired;
  const [copilotReadRound, setCopilotReadRound] = useState(0);
  const copilotCatalog = useCopilotModels(
    copilotAvailable && !modelGatewayEnforced,
    cursorMenuOpen,
    copilotReadRound,
  );
  const copilotRefusal = useCopilotRefusal(
    props.allowCopilot === true && !copilotAvailable && !modelGatewayEnforced,
    cursorMenuOpen,
    copilotReadRound,
  );
  const copilotRepair = useCopilotMenuRepair(
    copilotCatalog.refusal ?? copilotRefusal,
    () => setCopilotReadRound((round) => round + 1),
    ownerDocument,
  );
  const copilotCatalogMessage = copilotCatalog.refusal
    ? copilotRepair.message
    : copilotCatalog.message;
  const opencodeCatalog = useOpenCodeModels(
    opencodeAvailable && !modelGatewayEnforced,
    cursorMenuOpen,
  );
  const antigravityModels = catalogSnapshot?.antigravity;
  const antigravityWanted =
    props.allowAntigravity === true && !modelGatewayEnforced;
  const antigravityHostSupport = useAntigravityHostSupport(antigravityWanted);
  const antigravityEnabled = antigravityHostSupport === true;
  const antigravityAvailable =
    antigravityEnabled && Boolean(antigravityModels?.length);
  const disconnectedManagedHarnesses: ModelPickerManagedHarness[] = [];
  if (props.allowOpenCode === true && !opencodeAvailable)
    disconnectedManagedHarnesses.push('opencode');
  if (props.allowCopilot === true && !copilotAvailable && !modelGatewayEnforced)
    disconnectedManagedHarnesses.push('copilot');
  if (props.allowCursor === true && !cursorAvailable && !modelGatewayEnforced)
    disconnectedManagedHarnesses.push('cursor');
  const unsupportedHarnesses = useUnsupportedManagedHarnesses(
    disconnectedManagedHarnesses,
  );
  const antigravityEntry = antigravityPickerEntry({
    hostSupport: antigravityHostSupport,
    released: antigravityReleased,
    available: antigravityAvailable,
  });
  const unsupportedHarnessReason = (
    harness: ModelPickerManagedHarness,
  ): { unavailableReason?: string } =>
    (
      harness === 'antigravity'
        ? antigravityEntry.unsupported
        : unsupportedHarnesses.has(harness)
    )
      ? {
          unavailableReason: modelPickerHarnessSetupReason(
            harness,
            'unsupported_host',
            {
              kind: 'local',
              platformName: modelPickerPlatformName(window.platform),
            },
          ),
        }
      : {};
  const opencodeModels = opencodeCatalog.models;
  const copilotModels = copilotCatalog.models;
  const cursorModels = cursorCatalog.models;
  const managedMappings = useMemo(() => {
    void cursorModels;
    void copilotModels;
    void opencodeModels;
    void catalogSnapshot;
    return {
      cursor:
        cursorSelectable && !modelGatewayEnforced
          ? getModelPickerMappings('cursor')
          : {},
      copilot:
        copilotAvailable && !modelGatewayEnforced
          ? getModelPickerMappings('copilot')
          : {},
      opencode:
        opencodeAvailable && !modelGatewayEnforced
          ? getModelPickerMappings('opencode')
          : {},
    };
  }, [
    cursorModels,
    copilotModels,
    opencodeModels,
    catalogSnapshot,
    cursorSelectable,
    copilotAvailable,
    opencodeAvailable,
    modelGatewayEnforced,
  ]);
  const hostedHarness = lockedHarness ?? executionHarness;
  const currentProvider = currentModel
    ? (getModelSource(currentModel) === 'ai-gateway' ||
        hostedHarness === 'opencode') &&
      hostedHarness
      ? hostedHarness
      : getProviderForModel(currentModel)
    : undefined;
  const currentModelRetired =
    currentModel !== undefined &&
    catalogSnapshot !== null &&
    gatewayCatalogStatus !== 'loading' &&
    gatewayCatalogStatus !== 'failed' &&
    !isAgentModel(currentModel) &&
    !isOllamaModel(currentModel) &&
    resolveKnownModel(currentModel) === undefined;
  const currentModelLabel = currentModel
    ? currentModelRetired
      ? RETIRED_MODEL_LABEL
      : getModelDisplayName(currentModel)
    : (placeholderLabel ?? WORKSPACE_DEFAULT_LABEL);

  const rowGroups = useMemo((): {
    agentRows: readonly ModelRow[];
    selectionRows: readonly ModelRow[];
    recoveryRows: readonly ModelRow[];
    providerGroups: readonly ModelRowGroup[];
    favoriteModelAliases: ReadonlyMap<string, string>;
    hiddenRows: { notBillableToCredits: number; orgGatewayOnly: number };
  } => {
    void laneFactsVersion;
    void catalogSnapshot;
    void harnessAssignments;
    void codexAccountModelsKey;
    const gatingEnabled = providerAvailability !== undefined;
    const canStartNewChat = onStartNewChat !== undefined;
    let hidden = 0;
    let orgGatewayHidden = 0;

    const resolveRow = (
      model: ChatModel,
      provider: AgentProviderType,
      staleAgent: boolean,
    ): ModelRow | null => {
      const selectedHarness =
        pickerRowHarness(provider, lockedHarness, leftoverHarness) ??
        lockedProvider ??
        (separateVendorTabs &&
        currentModel &&
        getCanonicalPickerModel(currentModel) === model
          ? currentProvider
          : undefined);
      const managedId =
        selectedHarness === 'cursor' ||
        selectedHarness === 'copilot' ||
        selectedHarness === 'opencode'
          ? managedMappings[selectedHarness][model]
          : undefined;
      const runtimeModel =
        managedId ??
        (managedMappings.cursor[model] && !lockedHarness && !lockedProvider
          ? resolveDefaultChatModel(model)
          : model);
      const runtimeProvider = getProviderForModel(runtimeModel) ?? provider;
      const gate = resolveModelRowGate({
        model: runtimeModel,
        provider: runtimeProvider,
        currentModel,
        gatingEnabled,
        availability: rowGateAvailability?.[runtimeProvider],
        billingValue: billing?.value,
        lockedProvider,
        lockedProviderBehavior,
        lockedProviderReason,
        lockedHarness,
        leftoverHarness,
        executionHarnessExplicitlyChosen,
        canStartNewChat,
        modelPolicy,
        staleAgent,
        modelGatewayEnforced,
        organizationName: activeOrganizationName,
        personalOwner,
        isGuest,
        libraryAccess,
      });
      if (gate.kind === 'hidden') {
        if (gate.cause === 'org-gateway-only') {
          orgGatewayHidden += 1;
        } else {
          hidden += 1;
        }
        return null;
      }
      return { model, runtimeModel, provider: runtimeProvider, gate };
    };

    const agents: ModelRow[] = [];
    const agentSelectionRows: ModelRow[] = [];
    const storedAgentRoute =
      currentModel && parseAgentRouteModelId(currentModel);
    const resolveAgentRow = (
      model: ChatModel,
      route: ChatModel,
    ): ModelRow | null => {
      const definition = resolveAgentModelDefinition(route);
      const baseProvider: AgentProviderType = definition
        ? (getProviderForModel(definition.baseModel) ??
          (isInheritingAgentModel(model) ? currentProvider : undefined) ??
          'claude')
        : 'claude';
      if (baseProvider === 'antigravity' && !antigravityAvailable) return null;
      if (baseProvider === 'cursor' && !cursorSelectable) return null;
      if (baseProvider === 'copilot' && !copilotAvailable) return null;
      if (baseProvider === 'opencode' && !opencodeAvailable) return null;
      const row = resolveRow(
        route,
        baseProvider,
        !getAgentModelAvailability(route).available,
      );
      return row && { ...row, model, selectionModel: model };
    };
    for (const model of AGENT_MODELS) {
      const defaultRow = resolveAgentRow(
        model,
        pinInheritingAgentModel(model, inheritedDefaultModel),
      );
      if (defaultRow) agentSelectionRows.push(defaultRow);
      const row =
        storedAgentRoute && storedAgentRoute.agentId === model && currentModel
          ? resolveAgentRow(model, currentModel)
          : defaultRow;
      if (row) agents.push(row);
    }

    const allGatewayOnlyModels = Array.from(
      new Set(
        [
          ...AI_GATEWAY_MODELS,
          ...CLAUDE_MODELS,
          ...CODEX_MODELS,
          ...OLLAMA_MODELS,
        ].filter(isGatewayOnlyModel),
      ),
    ).sort((a, b) =>
      getModelDisplayName(a).localeCompare(getModelDisplayName(b)),
    );
    const gatewayOnlyModels = allGatewayOnlyModels.filter(
      (model) => orgGatewayOrganizationId(model) === undefined,
    );
    const orgGatewayModels = allGatewayOnlyModels.filter(
      (model) => orgGatewayOrganizationId(model) !== undefined,
    );

    const buildRows = (
      models: readonly ChatModel[],
      provider: AgentProviderType | undefined,
    ): ModelRow[] => {
      const rows: ModelRow[] = [];
      for (const model of models) {
        const row = resolveRow(
          model,
          provider ?? getProviderForModel(model) ?? 'claude',
          false,
        );
        if (row) rows.push(row);
      }
      return rows;
    };

    const groups: ModelRowGroup[] = [
      ...(antigravityAvailable
        ? [
            {
              key: 'antigravity',
              rows: buildRows(
                antigravityModels?.map((model) => model.id) ?? [],
                'antigravity',
              ),
            },
          ]
        : []),
      ...(opencodeAvailable
        ? [
            {
              key: 'opencode',
              rows: buildRows(
                opencodeModels.map((model) => model.id),
                'opencode',
              ),
            },
          ]
        : []),
      ...(copilotAvailable
        ? [
            {
              key: 'copilot',
              rows: buildRows(
                copilotModels.map((model) => model.id),
                'copilot',
              ),
            },
          ]
        : []),
      ...(cursorSelectable
        ? [
            {
              key: 'cursor',
              rows: buildRows(
                cursorModels.map((model) => model.id),
                'cursor',
              ),
            },
          ]
        : []),
      {
        key: 'claude',
        rows: buildRows(
          CLAUDE_MODELS.filter((m) => !isGatewayOnlyModel(m)),
          'claude',
        ),
      },
      {
        key: 'codex',
        rows: buildRows(
          [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS].filter(
            (m) => !isGatewayOnlyModel(m),
          ),
          'codex',
        ),
      },
      {
        key: 'org-gateway',
        rows: buildRows(orgGatewayModels, undefined),
      },
      {
        key: 'ai-credits',
        rows: buildRows(gatewayOnlyModels, undefined),
      },
      {
        key: 'ollama',
        rows: buildRows(
          OLLAMA_MODELS.filter((m) => !isGatewayOnlyModel(m)),
          'ollama',
        ),
      },
    ];

    const listedIds = new Set(
      groups.flatMap((group) => group.rows.map((row) => row.model)),
    );
    const favoriteModelAliases = new Map<string, string>();
    return {
      agentRows: agents,
      selectionRows: [
        ...agentSelectionRows,
        ...groups.flatMap((group) => group.rows),
      ],
      recoveryRows: [
        ...agentSelectionRows,
        ...agents,
        ...groups.flatMap((group) => group.rows),
      ],
      favoriteModelAliases,
      providerGroups: groups.map((group) => ({
        ...group,
        rows: group.rows.filter((row) => {
          if (!separateVendorTabs) return true;
          const canonical = getCanonicalPickerModel(row.model);
          if (canonical === row.model) return true;
          favoriteModelAliases.set(row.model, canonical);
          return !listedIds.has(canonical);
        }),
      })),
      hiddenRows: {
        notBillableToCredits: hidden,
        orgGatewayOnly: orgGatewayHidden,
      },
    };
  }, [
    billing?.value,
    separateVendorTabs,
    managedMappings,
    antigravityAvailable,
    antigravityModels,
    cursorSelectable,
    cursorModels,
    copilotAvailable,
    copilotModels,
    opencodeAvailable,
    opencodeModels,
    catalogSnapshot,
    codexAccountModelsKey,
    laneFactsVersion,
    harnessAssignments,
    currentModel,
    currentProvider,
    inheritedDefaultModel,
    lockedProvider,
    lockedProviderBehavior,
    lockedProviderReason,
    lockedHarness,
    leftoverHarness,
    executionHarnessExplicitlyChosen,
    modelPolicy,
    modelGatewayEnforced,
    activeOrganizationName,
    personalOwner,
    isGuest,
    libraryAccess,
    onStartNewChat,
    providerAvailability,
    rowGateAvailability,
  ]);

  const {
    agentRows,
    selectionRows,
    recoveryRows,
    providerGroups,
    hiddenRows,
    favoriteModelAliases,
  } = rowGroups;
  const visibleRows = useMemo<readonly ModelRow[]>(
    () => [
      ...(!hideAgents ? agentRows : []),
      ...providerGroups.flatMap((group) => group.rows),
    ],
    [agentRows, hideAgents, providerGroups],
  );
  const catalog = useMemo<ModelCatalog>(() => {
    const nativeSortCeiling = Math.max(
      0,
      ...[
        ...(catalogSnapshot?.claude ?? []),
        ...(catalogSnapshot?.codex ?? []),
      ].map((model) => model.sortOrder ?? 0),
    );
    return visibleRows.map((row) => {
      const organizationId = orgGatewayOrganizationId(row.model);
      return organizationId === undefined
        ? rowToCatalogOption(row)
        : {
            ...orgRowToCatalogOption(row, organizationId),
            sortOrder: nativeSortCeiling + 0.5,
          };
    });
  }, [visibleRows, catalogSnapshot]);

  const vendorLabels = useMemo<Record<string, string>>(() => {
    const labels: Record<string, string> = {};
    for (const route of catalogSnapshot?.gatewayRoutes ?? []) {
      if (route.origin !== 'org-gateway' || !route.organizationId) continue;
      if (route.defaultAiGateway === false) continue;
      const key = orgVendorKey(route.organizationId);
      if (labels[key] !== undefined) continue;
      const model = (catalogSnapshot?.aiGatewayModels ?? []).find(
        (entry) => entry.id === route.modelId,
      );
      labels[key] =
        model?.familyLabel ??
        getModelFamilyMetadata(route.modelId)?.familyLabel ??
        'Your organization';
    }
    return labels;
  }, [catalogSnapshot]);
  const rowById = useMemo<ReadonlyMap<string, ModelRow>>(
    () =>
      new Map(visibleRows.map((row): [string, ModelRow] => [row.model, row])),
    [visibleRows],
  );
  const selectionRowById = useMemo<ReadonlyMap<string, ModelRow>>(
    () =>
      new Map(selectionRows.map((row): [string, ModelRow] => [row.model, row])),
    [selectionRows],
  );
  const catalogById = useMemo<ReadonlyMap<string, ModelCatalogOption>>(
    () =>
      new Map(
        catalog.map((option): [string, ModelCatalogOption] => [
          option.id,
          option,
        ]),
      ),
    [catalog],
  );
  const gatewayTabs = useMemo<readonly ModelPickerGatewayTab[]>(() => {
    const byGateway = new Map<
      `gateway:${string}`,
      {
        baseUrl: string | undefined;
        gatewayKind: AiGatewayKind | undefined;
        label: string | undefined;
        organizationId: string;
        modelIds: string[];
      }
    >();
    for (const route of catalogSnapshot?.gatewayRoutes ?? []) {
      if (route.origin !== 'org-gateway' || !route.organizationId) continue;
      if (!rowById.has(route.modelId)) continue;
      const id: `gateway:${string}` =
        route.aiGatewayId && route.defaultAiGateway === false
          ? `gateway:${route.organizationId}:${route.aiGatewayId}`
          : `gateway:${route.organizationId}`;
      const gateway = byGateway.get(id) ?? {
        baseUrl: route.baseUrl,
        gatewayKind: route.gatewayKind,
        label: (catalogSnapshot?.aiGatewayModels ?? []).find(
          (entry) => entry.id === route.modelId,
        )?.familyLabel,
        organizationId: route.organizationId,
        modelIds: [],
      };
      gateway.modelIds.push(route.modelId);
      byGateway.set(id, gateway);
    }
    return Array.from(byGateway, ([id, gateway]) => {
      const iconProvider = resolveAiGatewayPreset(
        gateway.baseUrl,
        gateway.gatewayKind,
      )?.id;
      return {
        id,
        label:
          gateway.label ??
          vendorLabels[orgVendorKey(gateway.organizationId)] ??
          'AI gateway',
        ...(iconProvider ? { iconProvider } : {}),
        modelIds: gateway.modelIds,
      };
    });
  }, [catalogSnapshot, rowById, vendorLabels]);
  const personalGatewayNeedsKey =
    personalOwner &&
    modelGatewayEnforced &&
    (personalGatewayKey === 'missing' || personalGatewayKey === 'old-url');
  const builtInRunnable = useMemo(
    () =>
      visibleRows.some(
        (row) =>
          orgGatewayOrganizationId(row.model) === undefined &&
          !isAgentModel(row.model) &&
          row.gate.kind === 'available',
      ),
    [visibleRows],
  );
  const preferredTab = preferredGatewayTabId({
    gatewayTabs,
    currentModel,
    builtInRunnable,
  });
  const currentModelBillingUnavailableReason = useMemo(() => {
    const gate = currentModel
      ? rowById.get(getAgentModelSelectionId(currentModel))?.gate
      : undefined;
    if (gate?.kind !== 'recoverable') return undefined;
    if (gate.recovery.kind === 'needs-billing-source')
      return MODEL_PICKER_ROW_CUE_COPY.needsBillingSourceHint(
        getProviderLabel(gate.recovery.provider),
      );
    return libraryRowLock(gate.recovery)?.hint;
  }, [currentModel, rowById]);
  const currentModelUnavailableReason =
    currentModelBillingUnavailableReason ?? props.localModelUnavailableReason;
  const { creditsRows, presentationCreditsRows } = useMemo(() => {
    const rows = new Map<string, ModelRow>();
    const presentationRows = new Map<string, ModelRow>();
    const resolveCreditsRow = (row: ModelRow): ModelRow | undefined => {
      const gateModel =
        row.selectionModel === undefined ? row.model : row.runtimeModel;
      if (!isCreditsRoutableNativeModel(gateModel)) return undefined;
      const provider = getProviderForModel(gateModel) ?? row.provider;
      const gate =
        providerAvailability === undefined
          ? row.gate
          : resolveModelRowGate({
              model: gateModel,
              provider,
              currentModel,
              gatingEnabled: true,
              availability: providerAvailability[provider],
              billingValue: 'ai-credits',
              requireCredits: true,
              lockedProvider,
              lockedProviderBehavior,
              lockedProviderReason,
              lockedHarness,
              leftoverHarness,
              executionHarnessExplicitlyChosen,
              canStartNewChat: onStartNewChat !== undefined,
              modelPolicy,
              staleAgent:
                row.gate.kind === 'hard-disabled' &&
                row.gate.cause === 'stale-agent',
              modelGatewayEnforced,
              organizationName: activeOrganizationName,
              personalOwner,
              isGuest,
              libraryAccess,
            });
      return gate.kind === 'hidden'
        ? undefined
        : { ...row, runtimeModel: gateModel, provider, gate };
    };
    for (const displayed of visibleRows) {
      const presentation = resolveCreditsRow(displayed);
      if (presentation) presentationRows.set(displayed.model, presentation);
      const picked = selectionRowById.get(displayed.model);
      const row = picked && resolveCreditsRow(picked);
      if (row) rows.set(row.model, row);
    }
    return { creditsRows: rows, presentationCreditsRows: presentationRows };
  }, [
    visibleRows,
    selectionRowById,
    providerAvailability,
    currentModel,
    lockedProvider,
    lockedProviderBehavior,
    lockedProviderReason,
    lockedHarness,
    leftoverHarness,
    executionHarnessExplicitlyChosen,
    onStartNewChat,
    modelPolicy,
    modelGatewayEnforced,
    activeOrganizationName,
    personalOwner,
    isGuest,
    libraryAccess,
  ]);
  const creditsModelIds = useMemo(
    () => new Set(creditsRows.keys()),
    [creditsRows],
  );
  const creditsRoutedModelIds = useMemo((): ReadonlySet<string> => {
    const routed = new Set<string>();
    for (const option of catalog) {
      if (!creditsModelIds.has(option.id)) continue;
      const harness = option.source ?? option.provider;
      const availability =
        harness === 'claude' || harness === 'codex'
          ? providerAvailability?.[harness]
          : undefined;
      if (
        billing?.value === 'ai-credits' ||
        ((aiCreditsRoutingMode === 'on' ||
          aiCreditsRoutingMode === 'on-quota') &&
          (billing?.value !== 'subscription' || billing.provider !== harness) &&
          availability !== undefined &&
          !availability.nativeAuth &&
          !availability.loading &&
          availability.creditsInconclusive !== true)
      ) {
        routed.add(option.id);
      }
    }
    return routed;
  }, [
    aiCreditsRoutingMode,
    billing?.value,
    billing?.provider,
    catalog,
    creditsModelIds,
    providerAvailability,
  ]);
  const harnessSupportedModelIds = useMemo<
    Record<string, readonly string[]>
  >(() => {
    const byHarness: Record<string, string[]> = {};
    const chatStarted =
      lockedHarness !== undefined || lockedProvider !== undefined;
    for (const option of catalog) {
      for (const choice of option.harnessChoices ?? []) {
        if (choice.harness === 'opencode' && opencodeAvailable)
          (byHarness.opencode ??= []).push(option.id);
      }
      for (const harness of ['cursor', 'copilot', 'opencode'] as const) {
        if (managedMappings[harness][option.id])
          (byHarness[harness] ??= []).push(option.id);
      }
      if (option.source !== 'ai-gateway' && option.source !== 'ollama')
        continue;
      const assignment = harnessAssignments?.assignments.find(
        (candidate) => candidate.modelId === option.id,
      );
      const assigned = assignment?.harness ?? option.harness ?? option.provider;
      const harnesses = chatStarted
        ? [assigned]
        : (assignment?.availableHarnesses ?? [assigned]);
      for (const harness of harnesses) {
        (byHarness[harness] ??= []).push(option.id);
      }
    }
    return byHarness;
  }, [
    catalog,
    opencodeAvailable,
    managedMappings,
    harnessAssignments,
    lockedHarness,
    lockedProvider,
  ]);
  const rowForHarness = useCallback(
    (
      row: ModelRow,
      harness: ModelHarness | undefined,
      harnessExplicitlyChosen = false,
    ): ModelRow | undefined => {
      const option = isAgentModel(row.model)
        ? rowToCatalogOption(row)
        : catalogById.get(row.model);
      const capturedOpenCode = (lockedHarness ?? lockedProvider) === 'opencode';
      if (
        capturedOpenCode &&
        !isOpenCodeModel(currentModel) &&
        harness &&
        harness !== 'opencode'
      ) {
        return {
          ...row,
          gate: {
            kind: 'hard-disabled',
            cause: 'locked-provider',
            reason: 'Start a new chat to change its execution harness.',
          },
        };
      }
      const selectedOpenCodeChoice =
        executionHarness === 'opencode' &&
        option?.harnessChoices?.some((choice) => choice.harness === 'opencode');
      const selectedHarness =
        harness ??
        (capturedOpenCode || selectedOpenCodeChoice ? 'opencode' : undefined);
      if (
        selectedHarness === 'opencode' &&
        getModelSource(row.runtimeModel) !== 'opencode-managed' &&
        (!managedMappings.opencode[row.model] ||
          (capturedOpenCode && !isOpenCodeModel(currentModel)))
      ) {
        const choice = option?.harnessChoices?.find(
          (entry) => entry.harness === 'opencode',
        );
        if (!choice) return undefined;
        if (!opencodeAvailable)
          return {
            ...row,
            provider: 'opencode',
            gate: {
              kind: 'hard-disabled',
              cause: 'no-billing-source',
              reason: 'Connect OpenCode in Settings.',
            },
          };
        const fundingAvailability = providerAvailability?.claude;
        const gate = resolveModelRowGate({
          model: row.runtimeModel,
          provider: 'opencode',
          selectedHarness: 'opencode',
          currentModel,
          gatingEnabled: providerAvailability !== undefined,
          availability: fundingAvailability
            ? { ...fundingAvailability, nativeAuth: opencodeAvailable }
            : undefined,
          requireCredits: choice.funding === 'ai-credits',
          billingValue:
            choice.funding === 'ai-credits' ? 'ai-credits' : undefined,
          lockedProvider,
          lockedProviderBehavior,
          lockedProviderReason,
          lockedHarness,
          executionHarnessExplicitlyChosen,
          canStartNewChat: false,
          modelPolicy,
          staleAgent: option?.available === false,
          modelGatewayEnforced,
          organizationName: activeOrganizationName,
          personalOwner,
          isGuest,
          libraryAccess,
        });
        return gate.kind === 'hidden'
          ? undefined
          : { ...row, provider: 'opencode', gate };
      }
      if (
        !harness ||
        ((lockedHarness || lockedProvider) && !harnessExplicitlyChosen)
      )
        return row;
      const runtimeModel =
        harness === 'cursor' || harness === 'copilot' || harness === 'opencode'
          ? managedMappings[harness][row.model]
          : isCursorModel(row.runtimeModel) ||
              isCopilotModel(row.runtimeModel) ||
              isOpenCodeModel(row.runtimeModel)
            ? row.model
            : undefined;
      if (!runtimeModel || runtimeModel === row.runtimeModel) return row;
      const provider = getProviderForModel(runtimeModel) ?? row.provider;
      const gate = resolveModelRowGate({
        model: runtimeModel,
        provider,
        currentModel,
        gatingEnabled: providerAvailability !== undefined,
        availability: rowGateAvailability?.[provider],
        billingValue: billing?.value,
        lockedProvider,
        lockedProviderBehavior,
        lockedProviderReason,
        lockedHarness,
        leftoverHarness,
        executionHarnessExplicitlyChosen,
        canStartNewChat: onStartNewChat !== undefined,
        modelPolicy,
        staleAgent: false,
        modelGatewayEnforced,
        organizationName: activeOrganizationName,
        personalOwner,
        isGuest,
        libraryAccess,
      });
      return gate.kind === 'hidden'
        ? undefined
        : { ...row, runtimeModel, selectionModel: undefined, provider, gate };
    },
    [
      catalogById,
      executionHarness,
      opencodeAvailable,
      activeOrganizationName,
      personalOwner,
      billing?.value,
      currentModel,
      managedMappings,
      executionHarnessExplicitlyChosen,
      isGuest,
      libraryAccess,
      leftoverHarness,
      lockedHarness,
      lockedProvider,
      lockedProviderBehavior,
      lockedProviderReason,
      modelGatewayEnforced,
      modelPolicy,
      onStartNewChat,
      providerAvailability,
      rowGateAvailability,
    ],
  );

  const handleRecoverRef = useRef<
    | ((
        model: ChatModel,
        recovery: ModelRecovery,
        billingFramework?: BillingFramework,
        selectedHarness?: ModelHarness,
      ) => void)
    | null
  >(null);
  const activateAgentRef = useRef<
    | ((
        model: ChatModel,
        billing?: BillingFramework,
        harness?: ModelHarness,
      ) => void)
    | null
  >(null);
  const lockedOptionState = useCallback(
    (
      row: ModelRow,
      billingFramework?: BillingFramework,
      selectedHarness?: ModelHarness,
    ): ModelPickerOptionState => {
      const { runtimeModel: model, gate } = row;
      const recover = (recovery: ModelRecovery) => (): void =>
        isAgentModel(row.model)
          ? activateAgentRef.current?.(
              row.model,
              billingFramework,
              selectedHarness,
            )
          : handleRecoverRef.current?.(
              model,
              recovery,
              billingFramework,
              selectedHarness,
            );
      const cue = resolveDesktopModelRowCue({
        model,
        provider: row.provider,
        agent: isAgentModel(row.model),
        gate,
        viewerLock: viewerLibraryLock,
        availability: providerAvailability?.[row.provider],
        billingValue: billingFramework ?? billing?.value,
        requireCredits: billingFramework === 'ai-credits',
      });
      if (gate.kind !== 'recoverable')
        return cue?.kind === 'available'
          ? { disabled: false, available: true }
          : { disabled: false };
      const { recovery } = gate;
      const lock =
        libraryRowLock(recovery) ??
        (cue?.kind === 'library-lock'
          ? libraryRowLock(libraryRecoveryFor(cue.access))
          : undefined);
      if (lock !== undefined)
        return {
          disabled: false,
          locked: {
            lock,
            onActivate: recover(recovery),
            ...(cue?.kind === 'library-lock' ? { keepsOrder: true } : {}),
          },
        };
      if (cue?.kind === 'needs-provider-sign-in')
        return {
          disabled: false,
          locked: {
            lock: {
              hint: MODEL_PICKER_ROW_CUE_COPY.needsProviderSignInHint(
                cue.providerLabel,
              ),
              label: MODEL_PICKER_ROW_CUE_COPY.needsProviderSignIn,
            },
            onActivate: recover(recovery),
            keepsOrder: true,
          },
        };
      if (recovery.kind === 'needs-billing-source')
        return {
          disabled: false,
          locked: {
            lock: {
              hint: MODEL_PICKER_ROW_CUE_COPY.needsBillingSourceHint(
                getProviderLabel(recovery.provider),
              ),
              label: MODEL_PICKER_ROW_CUE_COPY.needsProviderSignIn,
            },
            onActivate: recover(recovery),
          },
        };
      return { disabled: false };
    },
    [billing?.value, providerAvailability, viewerLibraryLock],
  );

  const getCreditsOptionState = (
    option: ModelCatalogOption,
    selection?: ModelPickerSelectionContext,
  ): ModelPickerOptionState => {
    const row = presentationCreditsRows.get(option.id);
    if (
      (!row && rowById.has(option.id)) ||
      ['cursor', 'copilot', 'opencode'].includes(selection?.harness ?? '')
    )
      return getOptionState(option, selection);
    if (!row)
      return { disabled: true, unavailableReason: 'Model unavailable.' };
    if (row.gate.kind === 'hard-disabled')
      return { disabled: true, unavailableReason: row.gate.reason };
    return lockedOptionState(row, 'ai-credits');
  };

  const getOptionState = useCallback(
    (
      option: ModelCatalogOption,
      selection?: ModelPickerSelectionContext,
    ): ModelPickerOptionState => {
      const listed = rowById.get(option.id);
      const row = listed
        ? rowForHarness(
            listed,
            toModelHarness(selection?.harness),
            selection?.harnessExplicitlyChosen,
          )
        : undefined;
      if (!row) {
        return { disabled: true, unavailableReason: 'Model unavailable.' };
      }
      if (row.gate.kind === 'hard-disabled')
        return { disabled: true, unavailableReason: row.gate.reason };
      return lockedOptionState(
        row,
        undefined,
        toModelHarness(selection?.harness) ??
          (row.provider === 'opencode' && !isOpenCodeModel(row.runtimeModel)
            ? 'opencode'
            : undefined),
      );
    },
    [lockedOptionState, rowById, rowForHarness],
  );

  const autoOption = useMemo<ModelPickerAutoOption | undefined>(() => {
    if (!auto) return undefined;
    if (hostedHarness === 'opencode' || currentProvider === 'opencode') {
      const reason =
        auto.unavailableReason ??
        managedOpenCodeAutoUnavailableReason(
          catalog.find(
            (option) =>
              option.id ===
              (currentModel
                ? getAgentModelSelectionId(currentModel)
                : undefined),
          ),
          catalog.filter((option) => {
            const state = getOptionState(option, { harness: 'opencode' });
            return !state.disabled && !state.locked;
          }),
        );
      return {
        ...auto,
        unavailableReason: reason,
        unavailableAction: auto.unavailableReason
          ? auto.unavailableAction
          : undefined,
      };
    }
    const candidateCount = catalog.filter(
      (option) =>
        option.kind !== 'agent' &&
        rowById.get(option.id)?.gate.kind !== 'hard-disabled',
    ).length;
    const unavailableReason =
      auto.unavailableReason ??
      (candidateCount < 2
        ? MODEL_PICKER_AUTO_REASONS.tooFewCandidates
        : undefined);
    return {
      selected: auto.selected,
      onSelect: (): void => {
        beginSelectionCommand();
        auto.onSelect();
      },
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(auto.unavailableReason && auto.unavailableAction
        ? { unavailableAction: auto.unavailableAction }
        : {}),
      ...(auto.hideWhenUnavailable ? { hideWhenUnavailable: true } : {}),
    };
  }, [
    auto,
    beginSelectionCommand,
    catalog,
    currentProvider,
    currentModel,
    getOptionState,
    hostedHarness,
    rowById,
  ]);

  const startRecovery = (
    pending: PendingModelRecovery,
    billingFramework?: BillingFramework,
    selectedHarness?: ModelHarness,
    transferred?: RecoveryEpisode,
    showModal = true,
  ): RecoveryEpisode | undefined => {
    if (!transferred) beginSelectionCommand();
    const target = props.recoveryTarget;
    const lease =
      transferred?.lease ??
      acquireModelRecoveryLease(
        target ?? {
          key: recoveryTargetKey,
          capture: (): undefined => undefined,
        },
        (): void => {
          ownedLeasesRef.current.delete(lease);
          for (const owned of ownedEpisodesRef.current)
            if (owned.lease === lease) ownedEpisodesRef.current.delete(owned);
        },
      );
    if (!lease.isCurrent()) return undefined;
    ownedLeasesRef.current.add(lease);
    const bindings = transferred?.fallbackBindings ?? {
      onModelChange: props.onModelChange,
      onRecoveryCommit,
    };
    const epoch = ++recoveryEpochRef.current;
    const chatKey = transferred?.chatKey ?? recoveryChatKey;
    let checkoutStarted = false;
    let continuationHeld = false;
    const retainContinuation = (): (() => void) => {
      continuationHeld = true;
      return lease.revoke;
    };
    const isAdmitted = (): boolean => {
      const live = livePickerRef.current;
      if (!live.mounted) return false;
      if (live.chatKey !== chatKey) return true;
      const row = live.rows.find(
        (candidate) =>
          candidate.model === pending.model ||
          candidate.runtimeModel === pending.model,
      );
      return (
        !live.disabled &&
        row !== undefined &&
        !(
          row.gate.kind === 'hard-disabled' &&
          (row.gate.cause === 'org-policy' || row.gate.cause === 'stale-agent')
        )
      );
    };
    const isCurrent: ModelRecoveryFreshness = (requestId): boolean => {
      if (!isAdmitted()) lease.revoke();
      return lease.isCurrent(requestId);
    };
    const episode: RecoveryEpisode = {
      pending,
      selectionModel:
        pending.intent === 'enable-ai-credits'
          ? pending.model
          : (recoveryRows.find((row) => row.runtimeModel === pending.model)
              ?.selectionModel ?? pending.model),
      epoch,
      chatKey,
      lease,
      isCurrent,
      isAdmitted,
      retainContinuation,
      complete: (): void => {
        checkoutStarted = false;
        if (!continuationHeld) lease.revoke();
      },
      scope: transferred?.scope ?? aiCreditsScope,
      retainSelection: (): void => {
        checkoutStarted = true;
      },
      dismiss: (): void => {
        if (!checkoutStarted && !continuationHeld) lease.revoke();
      },
      fallbackBindings: bindings,
      changeBilling: transferred?.changeBilling ?? billing?.onChange,
      startNewChat: transferred?.startNewChat ?? onStartNewChat,
      selectedBilling: billingFramework,
      changeModel: (model): void => {
        if (selectedHarness !== undefined)
          bindings.onModelChange(model, billingFramework, selectedHarness);
        else if (billingFramework !== undefined)
          bindings.onModelChange(model, billingFramework);
        else bindings.onModelChange(model);
      },
      commit: bindings.onRecoveryCommit
        ? (model): Promise<boolean> => {
            if (target)
              return (
                bindings.onRecoveryCommit?.(
                  model,
                  billingFramework,
                  selectedHarness,
                  isCurrent,
                  retainContinuation,
                ) ?? Promise.resolve(false)
              );
            if (selectedHarness !== undefined)
              return (
                bindings.onRecoveryCommit?.(
                  model,
                  billingFramework,
                  selectedHarness,
                ) ?? Promise.resolve(false)
              );
            if (billingFramework !== undefined)
              return (
                bindings.onRecoveryCommit?.(model, billingFramework) ??
                Promise.resolve(false)
              );
            return bindings.onRecoveryCommit?.(model) ?? Promise.resolve(false);
          }
        : undefined,
    };
    ownedEpisodesRef.current.add(episode);
    if (showModal) {
      recoveryChatKeyRef.current = chatKey;
      episodeRef.current = episode;
      setRecoveryEpisode(episode);
    }
    return episode;
  };
  const handleRecover = (
    model: ChatModel,
    recovery: ModelRecovery,
    billingFramework?: BillingFramework,
    selectedHarness?: ModelHarness,
  ): void => {
    const guestFallback =
      recovery.kind === 'needs-account'
        ? resolveGuestModelFallback({
            gatedModel: model,
            currentModel,
            rows: recoveryRows,
          })
        : undefined;
    startRecovery(
      { model, recovery, ...(guestFallback ? { guestFallback } : {}) },
      billingFramework,
      selectedHarness,
    );
  };
  handleRecoverRef.current = handleRecover;

  const pickedHarness = (
    selection?: ModelPickerSelectionContext,
  ): ModelHarness | undefined => {
    const harness = toModelHarness(selection?.harness);
    return harness !== undefined &&
      harness ===
        (pickerRowHarness(harness, lockedHarness, leftoverHarness) ??
          lockedProvider)
      ? undefined
      : harness;
  };

  const handleSelectModel = (
    modelId: string,
    selection?: ModelPickerSelectionContext,
  ): ModelPickerSelectionDisposition => {
    const listed = isAgentModel(modelId)
      ? selectionRowById.get(modelId)
      : rowById.get(modelId);
    if (!listed) return 'close';
    const requestedHarness = toModelHarness(selection?.harness);
    const pickedSelection =
      isAgentModel(modelId) &&
      requestedHarness &&
      !getChatHarnessOptions(listed.runtimeModel).includes(requestedHarness)
        ? undefined
        : selection;
    const selectedHarness = toModelHarness(pickedSelection?.harness);
    const row = rowForHarness(
      listed,
      selectedHarness,
      pickedSelection?.harnessExplicitlyChosen,
    );
    if (!row) return 'dismiss';
    const selected = row.selectionModel ?? row.runtimeModel;
    if (row.gate.kind === 'recoverable') {
      handleRecover(
        row.runtimeModel,
        row.gate.recovery,
        undefined,
        selectedHarness,
      );
      return 'dismiss';
    }
    if (row.gate.kind === 'hard-disabled') return 'dismiss';
    const gatewayCopy =
      !isAgentModel(selected) &&
      unbillableBuiltInProvider(
        selected,
        getRendererBillingLaneAvailability(),
      ) !== undefined
        ? personalGatewayRouteFor(selected, { allowVariantFallback: false })
            ?.model
        : undefined;
    if (gatewayCopy !== undefined) {
      beginSelectionCommand();
      const gatewayHarness = getExecutionHarnessForModel(gatewayCopy);
      if (
        gatewayHarness !== undefined &&
        gatewayHarness !==
          (pickerRowHarness(gatewayHarness, lockedHarness, leftoverHarness) ??
            lockedProvider)
      ) {
        props.onModelChange(gatewayCopy, undefined, gatewayHarness);
      } else {
        props.onModelChange(gatewayCopy);
      }
      return 'close';
    }
    beginSelectionCommand();
    const option = isAgentModel(modelId)
      ? rowToCatalogOption(row)
      : catalogById.get(modelId);
    const source = option?.source;
    const returningFromOpenCode =
      (hostedHarness === 'opencode' || currentProvider === 'opencode') &&
      !isOpenCodeModel(currentModel);
    const openCodeChoice = option?.harnessChoices?.some(
      (choice) => choice.harness === 'opencode',
    );
    let harness: ModelHarness | undefined;
    if (returningFromOpenCode) {
      if (selectedHarness) harness = pickedHarness(pickedSelection);
      else if (!openCodeChoice)
        harness = getExecutionHarnessForModel(row.runtimeModel);
    } else if (
      !isCursorModel(row.runtimeModel) &&
      !isCopilotModel(row.runtimeModel) &&
      !isOpenCodeModel(row.runtimeModel) &&
      (source === 'ai-gateway' ||
        source === 'ollama' ||
        selectedHarness === 'opencode')
    ) {
      harness = pickedHarness(pickedSelection);
    }
    if (harness) props.onModelChange(selected, undefined, harness);
    else props.onModelChange(selected);
    return 'close';
  };

  const handleSelectCredits = (
    modelId: string,
    selection?: ModelPickerSelectionContext,
  ): ModelPickerSelectionDisposition => {
    if (
      providerAvailability === undefined ||
      ['cursor', 'copilot', 'opencode'].includes(selection?.harness ?? '')
    )
      return handleSelectModel(modelId, selection);
    const row = creditsRows.get(modelId);
    if (!row) return handleSelectModel(modelId, selection);
    if (row.gate.kind === 'recoverable') {
      handleRecover(row.runtimeModel, row.gate.recovery, 'ai-credits');
      return 'dismiss';
    }
    if (row.gate.kind === 'hard-disabled') return 'dismiss';
    beginSelectionCommand();
    props.onModelChange(row.model, 'ai-credits');
    return 'close';
  };
  activateAgentRef.current = (model, framework, harness): void => {
    const selection = harness ? { harness } : undefined;
    if (framework === 'ai-credits') handleSelectCredits(model, selection);
    else handleSelectModel(model, selection);
  };

  const organizationEmptiedList = ((): 'gateway' | 'policy' | undefined => {
    const rows = Array.from(rowById.values());
    const blockedBy = (cause: 'org-gateway' | 'org-policy'): boolean =>
      rows.every(
        (row) => row.gate.kind === 'hard-disabled' && row.gate.cause === cause,
      );
    if (
      modelGatewayEnforced &&
      hasHydratedGatewayCatalog() &&
      blockedBy('org-gateway')
    )
      return 'gateway';
    if (modelPolicy.size > 0 && blockedBy('org-policy')) return 'policy';
    return undefined;
  })();
  const canConfirmSubscription =
    billing?.disabled === true &&
    billing.value === 'subscription' &&
    (billing.provider === 'claude' || billing.provider === 'codex') &&
    billing.lockKind === 'no-credits' &&
    billing.allowUnverifiedSubscription !== true &&
    providerAvailability?.[billing.provider]?.nativeAuth === false &&
    !modelGatewayEnforced &&
    currentModel !== undefined &&
    !isGatewayOnlyModel(currentModel) &&
    orgGatewayOrganizationId(currentModel) === undefined;

  const lockedTab:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode'
    | undefined =
    lockedHarness === 'claude' ||
    lockedHarness === 'codex' ||
    lockedHarness === 'cursor' ||
    lockedHarness === 'copilot' ||
    lockedHarness === 'opencode'
      ? lockedHarness
      : lockedProvider === 'claude' ||
          lockedProvider === 'codex' ||
          lockedProvider === 'cursor' ||
          lockedProvider === 'copilot' ||
          lockedProvider === 'opencode'
        ? lockedProvider
        : undefined;
  const harnessStatusLine = (message: string): JSX.Element => (
    <div
      role="status"
      data-testid="cursor-models-status"
      className="px-2 py-1 text-3xs leading-snug fg-secondary"
    >
      {message}
    </div>
  );
  const copilotStatusLine = (
    message: string,
    controls: ModelPickerMenuControls,
  ): JSX.Element => (
    <>
      {harnessStatusLine(message)}
      {copilotRepair.action ? (
        <Button
          size="compact"
          variant="secondary"
          className="w-full"
          data-testid="chat-model-copilot-repair"
          loading={copilotRepair.action.busy}
          onMouseDown={(event): void => event.preventDefault()}
          onClick={(): void => copilotRepair.action?.onSelect(controls)}
        >
          {copilotRepair.action.label}
        </Button>
      ) : null}
    </>
  );
  const footerHarnessStatus = separateVendorTabs
    ? undefined
    : cursorCatalog.message ||
      copilotCatalogMessage ||
      opencodeCatalog.message ||
      (copilotRefusal?.copilotEnabled ? copilotRepair.message : undefined);
  const footerStatusIsCopilotRefusal =
    footerHarnessStatus !== undefined &&
    footerHarnessStatus === copilotRepair.message;
  const harnessBrowser: Partial<
    NonNullable<ModelPickerMenuProps['harnessTabs']>
  > = {
    gatewayLayout: 'harnesses',
    ...COMPOSER_MODEL_PICKER_LAYOUT.tabs,
    defaultFavorites: DEFAULT_MODEL_PICKER_FAVORITES,
    favoriteModelAliases,
    creditsRoutedModelIds,
    ...(gatewayCatalogStatus === 'loading' || gatewayCatalogStatus === 'failed'
      ? {
          gatewayCatalog: {
            status: gatewayCatalogStatus,
            onRetry: (): void => {
              void useModelCatalogStore.getState().retryAiGatewayCatalog();
            },
          },
        }
      : {}),
    ...(lockedProviderBehavior === 'disabled' && lockedTab
      ? { initialTab: lockedTab }
      : {}),
    ...(gatewayTabs.length > 0 ? { gatewayTabs } : {}),
    ...(preferredTab ? { preferredTab } : {}),
    ...(organizationEmptiedList === 'gateway'
      ? {
          emptyCatalog: personalGatewayNeedsKey
            ? {
                title: 'Your AI gateway needs a key on this computer',
                subtitle: 'Its models appear here once you add it',
              }
            : personalOwner
              ? {
                  title: 'Your AI gateway has no available models',
                  subtitle: 'Add a model in AI gateway settings',
                }
              : organizationGatewayEmptyCatalog(activeOrganizationName),
        }
      : organizationEmptiedList === 'policy'
        ? {
            emptyCatalog: organizationEmptyCatalog(
              activeOrganizationName,
              managedPolicyOrganizationId,
            ),
          }
        : {}),
    supportedModelIds: harnessSupportedModelIds,
    harnessStatus: {
      ...(opencodeCatalog.message
        ? { opencode: harnessStatusLine(opencodeCatalog.message) }
        : {}),
      ...(cursorCatalog.message && !cursorCatalog.signInRequired
        ? { cursor: harnessStatusLine(cursorCatalog.message) }
        : {}),
      ...(copilotCatalogMessage
        ? {
            copilot: (controls: ModelPickerMenuControls): JSX.Element =>
              copilotStatusLine(copilotCatalogMessage, controls),
          }
        : {}),
    },
    runnableHarnesses: [
      ...(antigravityEntry.listed
        ? [
            {
              id: 'antigravity' as const,
              connected: antigravityAvailable,
              ...(antigravityEnabled &&
              !antigravityAvailable &&
              (catalogSnapshot?.antigravitySignIn === 'connected' ||
                catalogSnapshot?.antigravitySignIn === 'unknown')
                ? {
                    connectVia: 'settings' as const,
                    unavailableReason: modelPickerHarnessSetupReason(
                      'antigravity',
                      'unavailable',
                      { kind: 'local' },
                    ),
                  }
                : unsupportedHarnessReason('antigravity')),
            },
          ]
        : []),
      ...(props.allowOpenCode === true
        ? [
            {
              id: 'opencode' as const,
              connected: opencodeAvailable,
              ...unsupportedHarnessReason('opencode'),
            },
          ]
        : []),
      {
        id: 'claude',
        connected: providerAvailability?.claude.selectable ?? true,
        connectVia: 'sign-in',
      },
      {
        id: 'codex',
        connected: providerAvailability?.codex.selectable ?? true,
        connectVia: 'sign-in',
      },
      ...(props.allowCopilot === true && !modelGatewayEnforced
        ? [
            {
              id: 'copilot' as const,
              connected: copilotAvailable,
              ...(copilotRefusal
                ? {
                    unavailableReason:
                      copilotRepair.message ?? copilotRefusal.message,
                    ...(copilotRepair.action
                      ? { unavailableAction: copilotRepair.action }
                      : {}),
                  }
                : unsupportedHarnessReason('copilot')),
            },
          ]
        : []),
      ...(props.allowCursor === true && !modelGatewayEnforced
        ? [
            {
              id: 'cursor' as const,
              ...(cursorAvailable && cursorCatalog.signInRequired
                ? {
                    connected: false,
                    connectVia: 'settings' as const,
                    unavailableReason: modelPickerHarnessSetupReason(
                      'cursor',
                      'signed_out',
                      { kind: 'local' },
                    ),
                  }
                : {
                    connected: cursorAvailable,
                    ...unsupportedHarnessReason('cursor'),
                  }),
            },
          ]
        : []),
    ],
    onConnectHarness: (harness): void => {
      if (harness === 'claude' || harness === 'codex') {
        setBillingLoginProvider(harness);
      } else if (harness !== 'ollama') {
        useNavigationStore.getState().openSettings('account');
      }
    },
    onModelHarnessChange: (modelId, harness): void => {
      const next = toModelHarness(harness);
      if (next)
        void useModelCatalogStore.getState().setModelHarness(modelId, next);
    },
    ...(billing && (!billing.disabled || canConfirmSubscription)
      ? {
          billing: {
            modelIds: creditsModelIds,
            fallback: false,
            getPreference: () => ({
              payment:
                billing.value === 'ai-credits' ? 'credits' : 'subscription',
              fallback: false,
            }),
            onChange: (modelId, _harness, preference): void => {
              const next =
                preference.payment === 'credits'
                  ? 'ai-credits'
                  : 'subscription';
              if (canConfirmSubscription && next === 'ai-credits') {
                handleSelectCredits(modelId);
                return;
              }
              if (next !== billing.value || canConfirmSubscription) {
                beginSelectionCommand();
                billing.onChange(next);
              }
            },
          },
        }
      : {}),
  };

  const findRowGate = (model: ChatModel): string | undefined => {
    if (recoveryChatKey !== recoveryChatKeyRef.current) return undefined;
    const row = recoveryRows.find(
      (candidate) =>
        candidate.model === model || candidate.runtimeModel === model,
    );
    return row?.gate.kind === 'hard-disabled' &&
      row.gate.cause === 'locked-provider'
      ? row.gate.reason
      : undefined;
  };

  const onRestoreFocusRef = useRef(onRestoreFocus);
  onRestoreFocusRef.current = onRestoreFocus;

  const cloudGatePending = useCloudConnectGateStore((s) => s.pending);
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  const childSurfaceOwnsFocus =
    cloudGatePending !== null || billingLoginProvider !== null;
  const childSurfaceOwnsFocusRef = useRef(childSurfaceOwnsFocus);
  childSurfaceOwnsFocusRef.current = childSurfaceOwnsFocus;

  const clearPendingRecovery = useCallback(
    (options: { readonly restoreFocus?: boolean } = {}): void => {
      const episode = episodeRef.current;
      episode?.dismiss();
      episodeRef.current = null;
      setRecoveryEpisode(null);
      recoveryEpochRef.current += 1;
      if (
        (options.restoreFocus ?? true) &&
        livePickerRef.current.mounted &&
        livePickerRef.current.chatKey === recoveryChatKeyRef.current
      ) {
        onRestoreFocusRef.current?.();
      }
    },
    [],
  );

  const clearPendingRecoveryFromGuard = useCallback((): void => {
    episodeRef.current?.lease.revoke();
    clearPendingRecovery({
      restoreFocus: !childSurfaceOwnsFocusRef.current,
    });
  }, [clearPendingRecovery]);

  useEffect(() => {
    if (
      disabled &&
      pendingRecovery &&
      recoveryChatKey === recoveryEpisode?.chatKey
    ) {
      clearPendingRecoveryFromGuard();
    }
  }, [
    disabled,
    pendingRecovery,
    recoveryChatKey,
    recoveryEpisode?.chatKey,
    clearPendingRecoveryFromGuard,
  ]);

  useEffect(() => {
    if (!pendingRecovery || recoveryChatKey !== recoveryEpisode?.chatKey)
      return;
    const stillListed = recoveryRows.some(
      (row) =>
        row.model === pendingRecovery.model ||
        row.runtimeModel === pendingRecovery.model,
    );
    if (!stillListed) {
      clearPendingRecoveryFromGuard();
    }
  }, [
    pendingRecovery,
    recoveryRows,
    recoveryChatKey,
    recoveryEpisode?.chatKey,
    clearPendingRecoveryFromGuard,
  ]);

  useEffect(() => {
    if (!pendingRecovery || recoveryChatKey !== recoveryEpisode?.chatKey)
      return;
    if (pendingRecoveryAction !== 'select-model') return;
    const row = recoveryRows.find(
      (candidate) =>
        candidate.model === pendingRecovery.model ||
        candidate.runtimeModel === pendingRecovery.model,
    );
    if (!row) return;
    if (
      row.gate.kind === 'hard-disabled' &&
      (row.gate.cause === 'org-policy' || row.gate.cause === 'stale-agent')
    ) {
      clearPendingRecoveryFromGuard();
    }
  }, [
    pendingRecovery,
    pendingRecoveryAction,
    recoveryRows,
    recoveryChatKey,
    recoveryEpisode?.chatKey,
    clearPendingRecoveryFromGuard,
  ]);

  const livePickerRef = useRef({
    mounted: true,
    chatKey: recoveryChatKey,
    disabled,
    rows: recoveryRows,
  });
  livePickerRef.current.chatKey = recoveryChatKey;
  livePickerRef.current.disabled = disabled;
  livePickerRef.current.rows = recoveryRows;
  useEffect(() => {
    const live = livePickerRef.current;
    live.mounted = true;
    const owned = ownedLeasesRef.current;
    return (): void => {
      live.mounted = false;
      recoveryEpochRef.current += 1;
      for (const lease of owned) lease.revoke();
      owned.clear();
    };
  }, []);

  useEffect(() => {
    for (const episode of ownedEpisodesRef.current)
      if (!episode.isAdmitted()) episode.lease.revoke();
  }, [disabled, recoveryChatKey, recoveryRows]);

  const canApplyRecovery = (episode: RecoveryEpisode): boolean => {
    if (episode.isCurrent()) return true;
    episode.lease.revoke();
    if (episodeRef.current === episode)
      clearPendingRecovery({ restoreFocus: false });
    return false;
  };

  const commitRecoveryModel = async (
    episode: RecoveryEpisode,
    model: ChatModel,
  ): Promise<boolean> => {
    if (!canApplyRecovery(episode)) return false;
    const selection =
      model === episode.pending.model ? episode.selectionModel : model;
    if (episode.commit) return episode.commit(selection);
    episode.changeModel(selection);
    return true;
  };

  const handleUseGuestFallback = async (
    episode: RecoveryEpisode,
    fallback: GuestModelFallback,
  ): Promise<GuestFallbackOutcome> => {
    const unavailable: GuestFallbackOutcome = {
      kind: 'blocked',
      reason: guestFallbackUnavailableReason(fallback.label),
    };
    if (
      episodeRef.current !== episode ||
      !canApplyRecovery(episode) ||
      livePickerRef.current.chatKey !== episode.chatKey
    )
      return unavailable;
    const check = revalidateGuestModelFallback(
      fallback,
      livePickerRef.current.rows,
    );
    if (check.kind === 'blocked')
      return check.reason
        ? { kind: 'blocked', reason: check.reason }
        : unavailable;
    if (check.kind === 'recoverable') {
      startRecovery(
        { model: check.model, recovery: check.recovery },
        undefined,
        undefined,
        episode,
      );
      return { kind: 'redirected' };
    }
    const commit = episode.fallbackBindings.onRecoveryCommit;
    const accepted = commit
      ? await commit(
          check.model,
          undefined,
          undefined,
          episode.isCurrent,
          episode.retainContinuation,
        )
      : (episode.fallbackBindings.onModelChange(check.model), true);
    if (!accepted)
      return {
        kind: 'blocked',
        reason: findRowGate(check.model) ?? LOCKED_COMMIT_FALLBACK_REASON,
      };
    if (recoveryEpochRef.current === episode.epoch) {
      episode.complete();
      clearPendingRecovery();
    }
    return { kind: 'committed' };
  };

  const unlockModels = useUnlockModelsAction(recoveryAiCreditsScope);
  const handleUnlockPurchase = async (
    episode: RecoveryEpisode,
    onResumed?: (result: UnlockModelsResult) => void,
  ): Promise<UnlockModelsResult> => {
    if (episodeRef.current !== episode || !canApplyRecovery(episode))
      return { outcome: 'failed' };
    const { pending, chatKey } = episode;
    episode.retainSelection();
    let applied = false;
    const isStillWanted = (): boolean =>
      !applied &&
      livePickerRef.current.chatKey === chatKey &&
      episode.isCurrent();
    return unlockModels({
      source: 'desktop',
      modelId: episode.selectionModel,
      ...(chatKey !== undefined ? { chatId: chatKey } : {}),
      ...(onResumed ? { onResumed } : {}),
      isStillWanted,
      apply: async (): Promise<boolean> => {
        if (!isStillWanted()) return false;
        let landed: boolean;
        if (pending.intent === 'enable-ai-credits') {
          episode.changeBilling?.('ai-credits');
          landed = episode.changeBilling !== undefined;
        } else landed = await commitRecoveryModel(episode, pending.model);
        if (landed) {
          applied = true;
          episode.complete();
          if (recoveryEpochRef.current === episode.epoch)
            clearPendingRecovery();
        }
        return landed;
      },
    });
  };

  const canonicalModel = currentModel
    ? getCanonicalPickerModel(currentModel)
    : undefined;
  const managedChoices = canonicalModel
    ? Object.values(managedMappings).flatMap((mapping) =>
        mapping[canonicalModel] ? [mapping[canonicalModel]] : [],
      )
    : [];
  const harnessChoices =
    !modelGatewayEnforced &&
    !lockedHarness &&
    !lockedProvider &&
    canonicalModel &&
    getModelSource(canonicalModel) !== 'ai-gateway' &&
    managedChoices.length > 0
      ? [canonicalModel, ...managedChoices].flatMap((model) => {
          const provider = getProviderForModel(model);
          if (!provider) return [];
          const gate = resolveModelRowGate({
            model,
            provider,
            currentModel,
            gatingEnabled: providerAvailability !== undefined,
            availability: rowGateAvailability?.[provider],
            billingValue: billing?.value,
            lockedProvider,
            lockedProviderReason,
            lockedHarness,
            lockedProviderBehavior,
            canStartNewChat: false,
            modelPolicy,
            staleAgent: false,
            modelGatewayEnforced,
            organizationName: activeOrganizationName,
            personalOwner,
            isGuest,
            libraryAccess,
          });
          return [{ model, provider, gate }];
        })
      : [];
  const controlsDisabled = disabled || props.repairPending === true;
  const selectHarness = (harness: string): boolean => {
    if (controlsDisabled) return false;
    const choice = harnessChoices.find(({ provider }) => provider === harness);
    if (
      !choice ||
      choice.gate.kind === 'hard-disabled' ||
      choice.gate.kind === 'hidden'
    )
      return false;
    setHarnessMenuOpen(false);
    if (choice.gate.kind === 'recoverable')
      handleRecover(choice.model, choice.gate.recovery);
    else {
      beginSelectionCommand();
      props.onModelChange(choice.model);
    }
    return true;
  };
  useEffect(() =>
    registerChatHarnessAction(harnessPickerId, selectHarness, () => {
      const control = separateVendorTabs
        ? rootRef.current
        : harnessButtonRef.current;
      return Boolean(
        !controlsDisabled &&
        harnessChoices.length > 1 &&
        control?.isConnected &&
        control.checkVisibility?.({
          visibilityProperty: true,
          opacityProperty: true,
        }),
      );
    }),
  );
  useCurrentUiStateReporter(
    `chat.harnessPicker.${harnessPickerId}`,
    harnessChoices.length > 1 && !controlsDisabled
      ? {
          pickerId: harnessPickerId,
          model: canonicalModel ?? '',
          harness: currentProvider ?? '',
          availableHarnesses: harnessChoices
            .filter(
              ({ gate }) =>
                gate.kind !== 'hard-disabled' && gate.kind !== 'hidden',
            )
            .map(({ provider }) => provider),
        }
      : null,
  );

  const picker = (
    <div
      ref={rootRef}
      className={`relative flex items-center gap-1${allowTriggerShrink ? ' min-w-0' : ''}`}
    >
      {harnessChoices.length > 1 && !separateVendorTabs && (
        <>
          <ChatComposerToolbarChip
            buttonRef={harnessButtonRef}
            dataTestId="chat-harness-picker"
            label={getProviderLabel(currentProvider ?? 'codex')}
            title="Harness for this chat"
            ariaLabel="Harness for this chat"
            ariaHasPopup="menu"
            ariaExpanded={harnessMenuOpen}
            icon={null}
            disabled={controlsDisabled}
            active={harnessMenuOpen}
            onClick={(): void => setHarnessMenuOpen(!harnessMenuOpen)}
          />
          <Menu
            open={harnessMenuOpen}
            onOpenChange={setHarnessMenuOpen}
            anchorRef={harnessButtonRef}
            aria-label="Harness for this chat"
            placement="top-left"
          >
            {harnessChoices.map(({ provider, gate }) => {
              return (
                <MenuItem
                  key={provider}
                  data-testid={`chat-harness-option-${provider}`}
                  disabled={
                    gate.kind === 'hard-disabled' || gate.kind === 'hidden'
                  }
                  onClick={(): void => {
                    selectHarness(provider);
                  }}
                >
                  {getProviderLabel(provider)}
                </MenuItem>
              );
            })}
          </Menu>
        </>
      )}
      <ModelPickerMenu
        triggerControlProps={props.triggerControlProps}
        catalog={catalog}
        libraryAccess={libraryLabelAccess}
        harnessTabs={
          separateVendorTabs
            ? {
                brandIcon: <BrandLogo size={18} aria-hidden={true} />,
                brandLabel: brandText.shortName,
                favoritesStorageKey: 'unstoppable:model-picker-favorites',
                ...harnessBrowser,
                credits: {
                  modelIds: creditsModelIds,
                  active: billing?.value === 'ai-credits',
                  onSelect: handleSelectCredits,
                  getOptionState: getCreditsOptionState,
                },
              }
            : undefined
        }
        vendorLabels={
          separateVendorTabs
            ? { ...vendorLabels, ...COMPOSER_MODEL_PICKER_LAYOUT.vendorLabels }
            : vendorLabels
        }
        currentModel={
          currentModel
            ? getAgentModelSelectionId(
                separateVendorTabs &&
                  rowById.has(getCanonicalPickerModel(currentModel))
                  ? getCanonicalPickerModel(currentModel)
                  : currentModel,
              )
            : currentModel
        }
        currentModelLabel={currentModelLabel}
        {...(currentModelUnavailableReason
          ? { currentModelUnavailableReason }
          : {})}
        providerType={currentProvider}
        triggerProvider={currentProvider}
        onSelect={handleSelectModel}
        getOptionState={getOptionState}
        getOptionPresentation={(option, selection): ModelCatalogOption => {
          const row = rowById.get(option.id);
          const route =
            row &&
            rowForHarness(
              row,
              pickedHarness(selection),
              selection?.harnessExplicitlyChosen,
            );
          if (
            !route ||
            (!isCursorModel(route.runtimeModel) &&
              !isCopilotModel(route.runtimeModel) &&
              !isOpenCodeModel(route.runtimeModel))
          )
            return option;
          return (
            buildModelCatalogOption(route.runtimeModel, {
              provider: route.provider,
            }) ?? option
          );
        }}
        autoOption={autoOption}
        variant={capsule ? 'capsule' : 'compact'}
        {...(menuAlignOffset !== undefined ? { menuAlignOffset } : {})}
        {...(menuAlignRef ? { menuAlignRef } : {})}
        {...(menuAlignEdge ? { menuAlignEdge } : {})}
        {...(allowTriggerShrink ? { allowTriggerShrink } : {})}
        {...(foldTriggerIconWhenTight ? { foldTriggerIconWhenTight } : {})}
        {...(foldTriggerIconOnTruncate ? { foldTriggerIconOnTruncate } : {})}
        {...(hideTriggerChevron ? { hideTriggerChevron } : {})}
        hideLabel={hideLabel}
        disabled={controlsDisabled}
        openSignal={openSignal}
        externalTriggerRef={externalTriggerRef}
        onRestoreFocus={onRestoreFocus}
        onOpenChange={setCursorMenuOpen}
        allowWorkspaceDefault={allowWorkspaceDefault}
        workspaceDefaultLabel={props.workspaceDefaultLabel}
        onSelectWorkspaceDefault={
          props.allowWorkspaceDefault
            ? (): void => {
                beginSelectionCommand();
                props.onModelChange(undefined);
              }
            : undefined
        }
        placeholderLabel={placeholderLabel}
        triggerTooltip={triggerTooltip}
        testIdPrefix="chat-model"
        {...(separateVendorTabs
          ? COMPOSER_MODEL_PICKER_LAYOUT.menu
          : { footerGap: 'tight' })}
        footer={
          showBillingFooter ||
          showBillingSignIn ||
          (personalOwner && modelGatewayEnforced) ||
          hiddenRows.orgGatewayOnly > 0 ||
          footerHarnessStatus
            ? ({
                closeMenu,
                dismissMenu,
              }: ModelPickerMenuControls): JSX.Element => (
                <div role="group">
                  <Divider />
                  <div className="flex flex-col gap-1.5 pt-1">
                    <div className="empty:hidden">
                      {footerHarnessStatus
                        ? footerStatusIsCopilotRefusal
                          ? copilotStatusLine(footerHarnessStatus, {
                              closeMenu,
                              dismissMenu,
                            })
                          : harnessStatusLine(footerHarnessStatus)
                        : null}
                      {hiddenRows.orgGatewayOnly > 0 ||
                      (personalOwner && modelGatewayEnforced) ? (
                        <div
                          data-testid="chat-billing-org-gateway-note"
                          className="px-2 py-1 text-3xs leading-snug fg-secondary"
                        >
                          {personalOwner
                            ? 'Showing only your AI gateway.'
                            : `${activeOrganizationName ?? 'Your organization'} routes all models through its AI gateway.`}
                        </div>
                      ) : null}
                      {personalGatewayNeedsKey ? (
                        <Button
                          size="compact"
                          variant="secondary"
                          className="w-full"
                          data-testid="chat-model-gateway-add-key"
                          onMouseDown={(e): void => {
                            e.preventDefault();
                          }}
                          onClick={(): void => {
                            dismissMenu();
                            useNavigationStore.getState().openSettings(
                              'account',
                              personalGateway
                                ? {
                                    scrollTo: modelGatewayCredentialTarget(
                                      personalGateway.organizationId,
                                    ),
                                  }
                                : undefined,
                            );
                          }}
                        >
                          Add your key on this computer
                        </Button>
                      ) : null}
                      {billing && showBillingFooter ? (
                        <div className="flex flex-col gap-1.5">
                          <div>
                            <HoverCard
                              triggerWrapperClassName="w-full"
                              dataTestId="chat-billing-tooltip"
                              surfaceClassName="w-max max-w-56"
                              surfacePadding="relaxed"
                              content={
                                <span className="flex flex-col text-left">
                                  <span className="text-2xs font-medium leading-tight fg-primary">
                                    {billing.value === 'ai-credits'
                                      ? 'Currently billing to AI Credits'
                                      : 'Currently billing to your subscription'}
                                  </span>
                                  <span className="mt-0.5 text-3xs leading-snug fg-secondary">
                                    {billing.disabled
                                      ? (billing.lockedReason ??
                                        'This is the only billing option for this model.')
                                      : billing.value === 'ai-credits'
                                        ? 'Toggle off to use your Claude or Codex subscription.'
                                        : 'Toggle on to bill this chat to your AI Credits balance.'}
                                  </span>
                                </span>
                              }
                            >
                              <MenuItem
                                role="menuitemcheckbox"
                                aria-checked={billing.value === 'ai-credits'}
                                aria-disabled={billing.disabled === true}
                                disabled={billing.disabled === true}
                                aria-label="Bill this chat to AI Credits"
                                data-testid="chat-billing-framework"
                                onMouseDown={(e): void => {
                                  e.preventDefault();
                                }}
                                onClick={(event): void => {
                                  event.preventDefault();
                                  if (billing.disabled) {
                                    return;
                                  }
                                  beginSelectionCommand();
                                  const nextBilling: BillingFramework =
                                    billing.value === 'ai-credits'
                                      ? 'subscription'
                                      : 'ai-credits';
                                  if (
                                    nextBilling === 'ai-credits' &&
                                    isGuest &&
                                    currentModel !== undefined &&
                                    !isGuestAllowedSelection(currentModel)
                                  ) {
                                    dismissMenu();
                                    requestConnect(
                                      {
                                        title: guestModelGateTitle(),
                                        subtitle: null,
                                        toastMessage: guestModelGateToast(
                                          getModelDisplayName(currentModel),
                                        ),
                                        guestBenefits: true,
                                      },
                                      () => {},
                                    );
                                    return;
                                  }
                                  if (
                                    nextBilling === 'ai-credits' &&
                                    resolveModelLibraryLock(
                                      isGuest,
                                      libraryAccess,
                                    ) === 'needs_purchase' &&
                                    currentModel !== undefined &&
                                    !isGuestAllowedSelection(currentModel)
                                  ) {
                                    dismissMenu();
                                    startRecovery({
                                      model: currentModel,
                                      recovery: { kind: 'needs-purchase' },
                                      intent: 'enable-ai-credits',
                                    });
                                    return;
                                  }
                                  billing.onChange(nextBilling);
                                  if (separateVendorTabs) closeMenu();
                                }}
                                className={
                                  billing.disabled === true ? '' : 'group'
                                }
                              >
                                <span className="min-w-0 flex-1 truncate">
                                  Use AI Credits
                                </span>
                                <CompactToggleIndicator
                                  checked={billing.value === 'ai-credits'}
                                />
                              </MenuItem>
                            </HoverCard>
                          </div>
                          {billing.value === 'ai-credits' &&
                          billing.duration?.kind === 'until-switch' ? (
                            <div
                              data-testid="chat-billing-duration"
                              className="px-2 text-3xs leading-snug fg-secondary"
                            >
                              This chat stays on AI Credits until you switch
                              back.
                            </div>
                          ) : null}
                          {billing.disabled && billing.lockedReason ? (
                            <div
                              data-testid="chat-billing-locked-reason"
                              className="px-2 text-3xs leading-snug fg-secondary"
                            >
                              {billing.lockedReason}
                            </div>
                          ) : null}
                          {hiddenRows.notBillableToCredits > 0 ? (
                            <div
                              data-testid="chat-billing-hidden-count"
                              className="px-2 text-3xs leading-snug fg-secondary"
                            >
                              {billing.disabled
                                ? hiddenRows.notBillableToCredits === 1
                                  ? '1 model is hidden because AI Credits can’t pay for it.'
                                  : `${hiddenRows.notBillableToCredits} models are hidden because AI Credits can’t pay for them.`
                                : hiddenRows.notBillableToCredits === 1
                                  ? '1 model is hidden because AI Credits can’t pay for it — turn AI Credits off to see it.'
                                  : `${hiddenRows.notBillableToCredits} models are hidden because AI Credits can’t pay for them — turn AI Credits off to see them.`}
                            </div>
                          ) : null}
                          {billing.disabled &&
                          billing.lockKind === 'no-credits' ? (
                            <div className="px-2">
                              <GetAiCreditsCta
                                variant="inline"
                                label={AI_CREDITS_PURCHASE_LABEL}
                                {...(aiCreditsScope ? { aiCreditsScope } : {})}
                                onGetCreditsClick={(): void => {
                                  if (!currentModel) return;
                                  creditsEpisodeRef.current =
                                    startRecovery(
                                      {
                                        model: currentModel,
                                        recovery: { kind: 'needs-credits' },
                                        intent: 'enable-ai-credits',
                                      },
                                      undefined,
                                      undefined,
                                      undefined,
                                      false,
                                    ) ?? null;
                                }}
                                onCovered={(): boolean => {
                                  const episode = creditsEpisodeRef.current;
                                  if (!episode || !canApplyRecovery(episode))
                                    return false;
                                  episode.changeBilling?.('ai-credits');
                                  episode.complete();
                                  return episode.changeBilling !== undefined;
                                }}
                                billingDestination="browser"
                                confirmArrival="model-picker"
                                {...(currentModel
                                  ? {
                                      onNeedsRecovery: (): void => {
                                        const episode =
                                          creditsEpisodeRef.current;
                                        if (
                                          !episode ||
                                          !canApplyRecovery(episode)
                                        )
                                          return;
                                        dismissMenu();
                                        recoveryChatKeyRef.current =
                                          episode.chatKey;
                                        episodeRef.current = episode;
                                        setRecoveryEpisode(episode);
                                      },
                                    }
                                  : {})}
                                dataTestId="chat-billing-get-credits"
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {separateVendorTabs &&
                      showBillingSignIn &&
                      billing?.lockedReason ? (
                        <div
                          data-testid="chat-billing-locked-reason"
                          className="px-2 py-1 text-3xs leading-snug fg-secondary"
                        >
                          {billing.lockedReason}
                        </div>
                      ) : null}
                    </div>
                    {billing &&
                    billing.disabled &&
                    (billing.lockKind === 'no-native-login' ||
                      billing.lockKind === 'no-billing-source') &&
                    (billing.provider === 'claude' ||
                      billing.provider === 'codex') ? (
                      <Button
                        size="compact"
                        className="w-full"
                        data-testid="chat-billing-sign-in"
                        onMouseDown={(e): void => {
                          e.preventDefault();
                        }}
                        onClick={(): void => {
                          dismissMenu();
                          if (
                            billing.provider === 'claude' ||
                            billing.provider === 'codex'
                          ) {
                            setBillingLoginProvider(billing.provider);
                          }
                        }}
                      >
                        {connectProviderLabel(
                          getProviderLabel(billing.provider),
                        )}
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
            : undefined
        }
      />
      {copilotRepair.dialog}
      {billingLoginProvider ? (
        <AuthLoginModal
          provider={billingLoginProvider}
          ownerDocument={ownerDocument}
          onClose={(): void => setBillingLoginProvider(null)}
        />
      ) : null}
      {pendingRecovery ? (
        <ModelRecoveryModal
          key={recoveryAttempt}
          pending={pendingRecovery}
          ownerDocument={ownerDocument}
          {...(recoveryAiCreditsScope
            ? { aiCreditsScope: recoveryAiCreditsScope }
            : {})}
          onCommit={async (model): Promise<ModelCommitOutcome> => {
            const episode = recoveryEpisode;
            if (
              !episode ||
              episodeRef.current !== episode ||
              !canApplyRecovery(episode)
            )
              return { ok: false, reason: LOCKED_COMMIT_FALLBACK_REASON };
            const accepted =
              episode.pending.intent === 'enable-ai-credits'
                ? (episode.changeBilling?.('ai-credits'),
                  episode.changeBilling !== undefined)
                : await commitRecoveryModel(episode, model);
            if (!accepted)
              return {
                ok: false,
                reason: findRowGate(model) ?? LOCKED_COMMIT_FALLBACK_REASON,
              };
            if (recoveryEpochRef.current === episode.epoch) {
              episode.complete();
              clearPendingRecovery();
            }
            return { ok: true };
          }}
          {...(recoveryEpisode?.startNewChat
            ? {
                onStartNewChat: (model: ChatModel): void => {
                  const episode = recoveryEpisode;
                  if (
                    episodeRef.current !== episode ||
                    !canApplyRecovery(episode)
                  )
                    return;
                  episode.startNewChat?.(
                    model === episode.pending.model
                      ? episode.selectionModel
                      : model,
                    episode.selectedBilling,
                  );
                  if (recoveryEpochRef.current === episode.epoch)
                    clearPendingRecovery();
                },
              }
            : {})}
          onCancel={(): void => {
            if (recoveryEpisode && episodeRef.current === recoveryEpisode)
              clearPendingRecovery();
          }}
          onUnlockPurchase={(onResumed): Promise<UnlockModelsResult> =>
            recoveryEpisode
              ? handleUnlockPurchase(recoveryEpisode, onResumed)
              : Promise.resolve({ outcome: 'failed' })
          }
          onUseGuestFallback={(fallback): Promise<GuestFallbackOutcome> =>
            recoveryEpisode
              ? handleUseGuestFallback(recoveryEpisode, fallback)
              : Promise.resolve({
                  kind: 'blocked',
                  reason: LOCKED_COMMIT_FALLBACK_REASON,
                })
          }
        />
      ) : null}
    </div>
  );
  return picker;
}
