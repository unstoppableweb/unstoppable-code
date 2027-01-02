import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import type {
  AgentProviderType,
  ChatBillingFramework,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  getCurrentModelHarnessCatalog,
  getProviderForChatModel,
  hasGatewayModelRoutes,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  isOllamaModel,
} from '@canopy/desktop-shared/types';
import { isUnavailableModelSelection } from '@canopy/execution-engine/lib/gateway-model-availability';
import { isModelBlockedTriState } from '@canopy/desktop-shared/lib/model-policy';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  chatAiCreditsScope,
  readNavigationScopeKey,
} from '@/lib/aiCreditsScope';
import {
  refreshModelLibraryAccess,
  refreshWorkModelLibraryAccess,
  useModelLibraryAccessStore,
} from '@/lib/modelLibraryAccess';
import {
  resolveModelRowGate,
  type ModelRowGate,
} from '@/lib/modelPickerRowGate';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';
import { useChatStore } from '@/stores/chatStore';
import { resolveBillingSeed } from '@/stores/chat/defaults';
import {
  billingSeedFields,
  isTabAiCreditsRouted,
} from '@/stores/chat/tab-utils';
import {
  getRendererModelFactsVersion,
  getRendererModelGatewayEnforced,
  getRendererModelPolicy,
  isRendererModelPolicyHydrated,
} from '@/stores/modelPolicyRuntime';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { homeModelDisplayLabel } from './homeModelFailureCopy';
import { getHomeScope } from './homeScope';
import { organizationProjectsAvailable } from '@/hooks/useCanopyOrgProjectsEnabled';

export type HomeModelRefusalReason =
  | 'needs-account'
  | 'needs-purchase'
  | 'not-routable'
  | 'org-policy'
  | 'org-gateway'
  | 'unknown-model';

export type HomeModelPreflightResult =
  | { ok: true }
  | { ok: false; reason: HomeModelRefusalReason; modelLabel: string };

export interface HomeModelEligibilityFacts {
  readonly isGuest?: boolean;
  readonly libraryAccess?: ModelLibraryAccess;
  readonly billingSeed?: ChatBillingFramework;
  readonly modelPolicy?: ReadonlySet<string>;
  readonly modelGatewayEnforced?: boolean;
  readonly catalogLoaded?: boolean;
}

export interface HomeModelSelection {
  model: string;
  executionHarness?: ModelHarness;
  aiCreditsRouted?: boolean;
}

const NO_POLICY: ReadonlySet<string> = new Set<string>();

const UNKNOWN_AVAILABILITY: ProviderModelAvailability = {
  selectable: true,
  nativeAuth: true,
  creditsEligible: true,
  loading: true,
  creditsLoading: true,
};

function selectionProvider(selection: HomeModelSelection): AgentProviderType {
  const { model, executionHarness } = selection;
  if (
    executionHarness === 'cursor' ||
    executionHarness === 'copilot' ||
    executionHarness === 'opencode'
  )
    return executionHarness;
  return (
    getProviderForChatModel(model, executionHarness) ??
    (isOllamaModel(model) ? 'ollama' : (executionHarness ?? 'claude'))
  );
}

function refusalForGate(gate: ModelRowGate): HomeModelRefusalReason | null {
  switch (gate.kind) {
    case 'hidden':
      return gate.cause === 'org-gateway-only' ? 'org-gateway' : 'not-routable';
    case 'hard-disabled':
      if (gate.cause === 'org-policy' || gate.cause === 'org-gateway')
        return gate.cause;
      return gate.cause === 'stale-agent' ? 'unknown-model' : null;
    case 'recoverable':
      return gate.recovery.kind === 'needs-account' ||
        gate.recovery.kind === 'needs-purchase'
        ? gate.recovery.kind
        : null;
    case 'available':
      return null;
  }
}

function refusalReason(
  selection: HomeModelSelection,
  facts: HomeModelEligibilityFacts,
): HomeModelRefusalReason | null {
  const { model, executionHarness } = selection;
  if (
    facts.modelPolicy !== undefined &&
    isModelBlockedTriState(
      model,
      facts.modelPolicy,
      facts.catalogLoaded === true,
    ) === true
  )
    return 'org-policy';
  const provider = selectionProvider(selection);
  const nativeOrGateway = provider === 'claude' || provider === 'codex';
  const catalog = getCurrentModelHarnessCatalog();
  const catalogHasModels =
    catalog.claudeModels.length > 0 ||
    catalog.codexModels.length > 0 ||
    catalog.aiGatewayModels.length > 0;
  const unknownModel =
    facts.catalogLoaded === true &&
    catalogHasModels &&
    nativeOrGateway &&
    isUnavailableModelSelection(model, provider);
  const aiCreditsRouted =
    selection.aiCreditsRouted ??
    isTabAiCreditsRouted({
      ...billingSeedFields(facts.billingSeed),
      model,
    });
  const library =
    facts.isGuest === undefined
      ? { isGuest: false }
      : { isGuest: facts.isGuest, libraryAccess: facts.libraryAccess };
  return refusalForGate(
    resolveModelRowGate({
      model,
      provider,
      ...(executionHarness ? { selectedHarness: executionHarness } : {}),
      currentModel: undefined,
      gatingEnabled: true,
      availability: UNKNOWN_AVAILABILITY,
      billingValue: aiCreditsRouted ? 'ai-credits' : 'subscription',
      requireCredits: aiCreditsRouted && nativeOrGateway,
      lockedProvider: undefined,
      lockedProviderBehavior: 'disabled',
      lockedProviderReason: undefined,
      lockedHarness: undefined,
      canStartNewChat: false,
      modelPolicy: NO_POLICY,
      staleAgent: unknownModel,
      modelGatewayEnforced:
        facts.modelGatewayEnforced === true && hasGatewayModelRoutes(),
      ...library,
    }),
  );
}

export function evaluateHomeModelEligibility(
  selection: HomeModelSelection,
  facts: HomeModelEligibilityFacts,
): HomeModelPreflightResult {
  const reason = refusalReason(selection, facts);
  return reason === null
    ? { ok: true }
    : {
        ok: false,
        reason,
        modelLabel: homeModelDisplayLabel(selection.model),
      };
}

async function readIsGuest(): Promise<boolean | undefined> {
  const loadAccount = window.api?.loadCanopyCloudAccount;
  if (typeof loadAccount !== 'function') return undefined;
  try {
    const account = await loadAccount();
    return account.read && account.read !== 'ok'
      ? undefined
      : isGuestAccount(account);
  } catch (error) {
    reportClientAppError(error);
    return undefined;
  }
}

async function readLibraryAccess(
  workspaceId: string | null,
): Promise<ModelLibraryAccess | undefined> {
  try {
    const read = await refreshWorkModelLibraryAccess(
      chatAiCreditsScope(workspaceId),
    );
    if (!read) return undefined;
    if (useModelLibraryAccessStore.getState().accountKey === undefined) {
      await refreshModelLibraryAccess();
    }
    return read.accountKey === useModelLibraryAccessStore.getState().accountKey
      ? read.access
      : undefined;
  } catch (error) {
    reportClientAppError(error);
    return undefined;
  }
}

function readOwnerPolicyFacts(
  workspaceId: string | null,
): Pick<HomeModelEligibilityFacts, 'modelPolicy' | 'modelGatewayEnforced'> {
  if (!isRendererModelPolicyHydrated()) return {};
  const orgProjects = organizationProjectsAvailable();
  if (orgProjects && !useWorkspaceContextStore.getState().hydrated) return {};
  if (workspaceId !== null && !getHomeScope().isInScope(workspaceId)) return {};
  return {
    modelPolicy: getRendererModelPolicy(),
    modelGatewayEnforced: getRendererModelGatewayEnforced(),
  };
}

interface LoadedHomeModelFacts {
  readonly workspaceId: string | null;
  readonly accountEpoch: number;
  readonly factsVersion: number;
  readonly scopeKey: ReturnType<typeof readNavigationScopeKey>;
  readonly librarySnapshot: ReturnType<
    typeof useModelLibraryAccessStore.getState
  >;
  readonly facts: HomeModelEligibilityFacts;
}

let lastLoaded: LoadedHomeModelFacts | null = null;
let loadSequence = 0;
let lastLoadedSequence = 0;

export async function loadHomeModelEligibilityFacts(
  workspaceId: string | null,
): Promise<HomeModelEligibilityFacts> {
  loadSequence += 1;
  const sequence = loadSequence;
  const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
  const [isGuest, libraryAccess] = await Promise.all([
    readIsGuest(),
    readLibraryAccess(workspaceId),
  ]);
  const modelDefaults = useChatStore.getState().modelDefaults;
  const billingSeed = modelDefaults
    ? resolveBillingSeed(modelDefaults, workspaceId ?? undefined)
    : undefined;
  const facts: HomeModelEligibilityFacts = {
    ...(isGuest === undefined ? {} : { isGuest }),
    ...(libraryAccess === undefined ? {} : { libraryAccess }),
    ...(billingSeed === undefined ? {} : { billingSeed }),
    ...readOwnerPolicyFacts(workspaceId),
    catalogLoaded: hasHydratedModelRegistry() && hasHydratedGatewayCatalog(),
  };
  if (
    sequence > lastLoadedSequence &&
    useWorkspaceContextStore.getState().accountEpoch === accountEpoch
  ) {
    lastLoadedSequence = sequence;
    lastLoaded = {
      workspaceId,
      accountEpoch,
      factsVersion: getRendererModelFactsVersion(),
      scopeKey: readNavigationScopeKey(),
      librarySnapshot: useModelLibraryAccessStore.getState(),
      facts,
    };
  }
  return facts;
}

export async function preflightHomeModel(
  workspaceId: string | null,
  selection: HomeModelSelection,
): Promise<HomeModelPreflightResult> {
  return evaluateHomeModelEligibility(
    selection,
    await loadHomeModelEligibilityFacts(workspaceId),
  );
}

export function cachedHomeModelRefusal(
  workspaceId: string | null,
  selection: HomeModelSelection,
): HomeModelPreflightResult {
  if (
    lastLoaded === null ||
    lastLoaded.workspaceId !== workspaceId ||
    lastLoaded.factsVersion !== getRendererModelFactsVersion() ||
    lastLoaded.scopeKey !== readNavigationScopeKey() ||
    lastLoaded.librarySnapshot !== useModelLibraryAccessStore.getState() ||
    lastLoaded.accountEpoch !== useWorkspaceContextStore.getState().accountEpoch
  )
    return { ok: true };
  return evaluateHomeModelEligibility(selection, lastLoaded.facts);
}
