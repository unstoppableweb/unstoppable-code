import { useMemo, useSyncExternalStore } from 'react';
import type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import {
  deriveCodexSpeedAvailability,
  deriveCodexSpeedOptions,
  supportsCodexPersistentEffort,
  describeCodexSpeedAvailability,
  isCodexSpeedCatalogRouteProfile,
  type CodexSpeedAvailability,
  type CodexSpeedRouteFacts,
  type CodexSpeedRouteProfile,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import type { CodexSpeedCatalog } from '@canopy/execution-engine/types/codex-speed-capabilities';
import {
  getExecutionHarnessForModel,
  getModelSource,
  resolveModelAlias,
  type ChatModel,
  type ModelHarness,
  type ModelHarnessSource,
} from '@canopy/desktop-shared/types';
import {
  CODEX_SPEED_LABELS,
  type CodexSpeedChoiceState,
  type CodexSpeedChoiceStates,
} from '@canopy/ui-shared';
import { useModelCatalogStore } from '../stores/modelCatalogStore';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '../stores/modelPolicyRuntime';
import {
  useCodexSpeedCapabilities,
  type CodexSpeedCapabilities,
} from './useCodexSpeedCapabilities';

export interface CodexSpeedRouteInput {
  model: ChatModel | null | undefined;
  modelSelection: 'explicit' | 'auto';
  modelSource: ModelHarnessSource | null | undefined;
  harness: ModelHarness | null | undefined;
  aiCreditsRouted: boolean;
  routeProfile?: CodexSpeedRouteProfile;
}

export function codexSpeedModelFacts(
  model: ChatModel | null | undefined,
  capturedHarness?: ModelHarness,
): Pick<CodexSpeedRouteInput, 'modelSource' | 'harness'> {
  if (!model) return { modelSource: undefined, harness: capturedHarness };
  return {
    modelSource: getModelSource(model),
    harness: getExecutionHarnessForModel(model, capturedHarness),
  };
}

export interface CodexSpeedRouteRequest {
  model: ChatModel | null | undefined;
  auto: boolean;
  capturedHarness?: ModelHarness;
  aiCreditsRouted: boolean;
  routeProfile?: CodexSpeedRouteProfile;
}

export function codexSpeedRouteInput({
  model,
  auto,
  capturedHarness,
  aiCreditsRouted,
  routeProfile,
}: CodexSpeedRouteRequest): CodexSpeedRouteInput {
  return {
    model,
    modelSelection: auto ? 'auto' : 'explicit',
    ...codexSpeedModelFacts(model, capturedHarness),
    aiCreditsRouted,
    ...(routeProfile ? { routeProfile } : {}),
  };
}

function resolveRouteProfile(
  input: CodexSpeedRouteInput,
): CodexSpeedRouteProfile {
  if (input.aiCreditsRouted) return 'ai-credits';
  switch (input.modelSource) {
    case 'ai-gateway':
      return 'ai-credits';
    case 'ollama':
      return 'ollama';
    case 'cursor-managed':
      return 'cursor';
    case 'claude-managed':
      return 'foreign';
    case 'codex-managed':
      break;
    default:
      return 'unknown';
  }
  if (input.harness === 'cursor') return 'cursor';
  if (input.harness !== 'codex') return input.harness ? 'foreign' : 'unknown';
  return input.routeProfile ?? 'unknown';
}

export function resolveCodexSpeedRouteFacts(
  input: CodexSpeedRouteInput,
): CodexSpeedRouteFacts {
  const model = input.model ?? null;
  const runtimeModel = model ? resolveModelAlias(model) : null;
  return {
    modelSelection: input.modelSelection,
    runtimeModel,
    ...(model && runtimeModel !== model ? { equivalentModels: [model] } : {}),
    modelSource: input.modelSource ?? null,
    harness: input.harness ?? null,
    routeProfile: resolveRouteProfile(input),
  };
}

const CHECKING_REASON = 'Checking whether Ultra fast can run for this model.';
const CHECKING: CodexSpeedChoiceState = {
  selectable: false,
  shortReason: 'Checking availability',
  reason: CHECKING_REASON,
};

const UNRESOLVED: CodexSpeedChoiceState = {
  selectable: false,
  shortReason: "Couldn't confirm availability",
  reason:
    "Couldn't confirm Ultra fast for this model. Try again, or choose Regular or Fast.",
};

function isDefinite(availability: CodexSpeedAvailability): boolean {
  switch (availability.reason) {
    case 'auto-model':
    case 'no-model':
    case 'route-not-native':
    case 'model-unlisted':
    case 'not-advertised':
    case 'denied':
      return true;
    case 'route-unknown':
    case 'catalog-unknown':
    case 'catalog-truncated':
    case 'model-ambiguous':
    case 'tiers-unknown':
    case 'not-gated':
    case 'advertised':
      return false;
  }
}

function shortReason(availability: CodexSpeedAvailability): string {
  switch (availability.reason) {
    case 'auto-model':
    case 'no-model':
      return 'Choose a specific model';
    case 'route-not-native':
      return 'Not available on this connection';
    case 'model-unlisted':
    case 'not-advertised':
      return 'Not offered for this model';
    case 'denied':
      return 'Recently declined';
    case 'route-unknown':
    case 'catalog-unknown':
    case 'catalog-truncated':
    case 'model-ambiguous':
    case 'tiers-unknown':
    case 'not-gated':
    case 'advertised':
      return "Couldn't confirm availability";
  }
}

function toChoiceState(
  availability: CodexSpeedAvailability,
): CodexSpeedChoiceState {
  if (availability.status === 'available') return { selectable: true };
  return {
    selectable: false,
    shortReason: shortReason(availability),
    reason:
      describeCodexSpeedAvailability(availability) ??
      "Couldn't confirm Ultra fast for this model. Try again, or choose Regular or Fast.",
    ...(isDefinite(availability) ? { definite: true } : {}),
  };
}

const ALWAYS: CodexSpeedChoiceState = { selectable: true };

export function codexSpeedChoiceStates({
  route,
  status,
  options,
}: {
  route: CodexSpeedRouteFacts;
  status: CodexSpeedCapabilities['status'];
  options: Record<CodexSpeed, CodexSpeedAvailability>;
}): CodexSpeedChoiceStates {
  const ultrafast = options.ultrafast;
  const unresolvedModel = route.modelSource === null || route.harness === null;
  const settled =
    unresolvedModel && ultrafast.status !== 'available'
      ? UNRESOLVED
      : toChoiceState(ultrafast);
  const checking =
    status === 'loading' &&
    (ultrafast.status === 'unknown' || settled === UNRESOLVED);
  return {
    standard: ALWAYS,
    fast: ALWAYS,
    ultrafast: checking ? CHECKING : settled,
  };
}

export function skipsUltraFastSilently(
  catalog: CodexSpeedCatalog | null,
  route: CodexSpeedRouteFacts,
  now: number,
): boolean {
  if (route.harness !== null && route.harness !== 'codex') return true;
  const { reason } = deriveCodexSpeedAvailability({
    catalog,
    route: {
      ...route,
      modelSelection: 'explicit',
      modelSource: 'codex-managed',
      harness: 'codex',
      routeProfile: 'codex-native',
    },
    speed: 'ultrafast',
    now,
  });
  switch (reason) {
    case 'no-model':
    case 'model-unlisted':
    case 'not-advertised':
      return true;
    case 'advertised':
    case 'denied':
      return false;
    default:
      return (
        route.modelSelection === 'auto' ||
        (route.modelSource !== null &&
          route.routeProfile !== 'unknown' &&
          !isCodexSpeedCatalogRouteProfile(route.routeProfile))
      );
  }
}

export function codexUltraFastNote(
  { ultrafast }: CodexSpeedChoiceStates,
  silent: boolean,
): string | null {
  return silent || ultrafast.selectable || !ultrafast.shortReason
    ? null
    : `${CODEX_SPEED_LABELS.ultrafast}: ${ultrafast.shortReason}.`;
}

export function codexSpeedBlockedReason(
  speed: CodexSpeed,
  states: CodexSpeedChoiceStates,
  status: CodexSpeedCapabilities['status'],
): string | null {
  if (speed !== 'ultrafast' || status === 'loading') return null;
  const state = states.ultrafast;
  if (state.selectable || state === CHECKING || state === UNRESOLVED)
    return null;
  return state.reason ?? null;
}

export function codexSpeedDowngrade(
  speed: CodexSpeed,
  states: CodexSpeedChoiceStates,
  status: CodexSpeedCapabilities['status'],
): CodexSpeed | null {
  if (codexSpeedBlockedReason(speed, states, status) === null) return null;
  if (states[speed].definite !== true) return null;
  return states.fast.selectable ? 'fast' : 'standard';
}

export function codexSpeedConnectionStates(
  catalog: CodexSpeedCatalog | null,
  status: CodexSpeedCapabilities['status'],
  routeProfile?: CodexSpeedRouteProfile,
): CodexSpeedChoiceStates {
  const proxyCatalog =
    routeProfile === 'account-proxy'
      ? catalog?.routes?.['account-proxy']
      : null;
  const proxyAdvertises = (model: string): boolean =>
    routeProfile !== 'account-proxy' ||
    (proxyCatalog?.models.some(
      (entry) =>
        (entry.model === model || entry.id === model) &&
        entry.tiers?.includes('ultrafast') === true,
    ) ??
      false);
  const proxyUnconfirmed =
    routeProfile === 'account-proxy' &&
    (!proxyCatalog ||
      proxyCatalog.status !== 'ready' ||
      proxyCatalog.truncated ||
      proxyCatalog.models.some((entry) => entry.tiers === null));
  const unconfirmed: CodexSpeedChoiceState = {
    selectable: false,
    shortReason: "Couldn't confirm availability",
    reason:
      "Couldn't confirm Ultra fast for this Codex connection. Try again, or choose Regular or Fast.",
  };
  let ultrafast: CodexSpeedChoiceState;
  if (status === 'loading') {
    ultrafast = {
      ...CHECKING,
      reason: 'Checking whether this Codex connection offers Ultra fast.',
    };
  } else if (
    !catalog ||
    routeProfile === undefined ||
    routeProfile === 'unknown'
  ) {
    ultrafast = unconfirmed;
  } else if (!isCodexSpeedCatalogRouteProfile(routeProfile)) {
    ultrafast = {
      selectable: false,
      shortReason: 'Not available on this connection',
      reason:
        'Ultra fast runs only on a Codex login. Choose Regular or Fast for this connection.',
    };
  } else if (catalog.status !== 'ready') {
    ultrafast = unconfirmed;
  } else if (
    catalog.models.some(
      (model) =>
        model.tiers?.includes('ultrafast') === true &&
        proxyAdvertises(model.model),
    )
  ) {
    ultrafast = ALWAYS;
  } else if (
    catalog.truncated ||
    catalog.models.some((model) => model.tiers === null) ||
    proxyUnconfirmed
  ) {
    ultrafast = unconfirmed;
  } else {
    ultrafast = {
      selectable: false,
      shortReason: 'Not offered on this Codex connection',
      reason:
        "This Codex connection doesn't offer Ultra fast. Choose Regular or Fast.",
    };
  }
  return { standard: ALWAYS, fast: ALWAYS, ultrafast };
}

export interface CodexSpeedControl {
  persistentAvailable: boolean;
  states: CodexSpeedChoiceStates;
  skipsSilently: boolean;
  status: CodexSpeedCapabilities['status'];
  refreshing: boolean;
  canRefresh: boolean;
  refresh: () => void;
  blockedReason: (speed: CodexSpeed) => string | null;
  downgrade: (speed: CodexSpeed) => CodexSpeed | null;
}

export function useCodexSpeedControl({
  enabled,
  route,
  chatRoute,
}: {
  enabled: boolean;
  route: CodexSpeedRouteRequest;
  chatRoute?: CodexSpeedRouteFacts | null;
}): CodexSpeedControl {
  const {
    model = null,
    auto,
    capturedHarness,
    aiCreditsRouted,
    routeProfile,
  } = route;
  const capabilities = useCodexSpeedCapabilities({
    enabled,
    model,
    routeProfile,
  });
  const { catalog, status, refreshing, error, refresh } = capabilities;
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const harnessRevision = useModelCatalogStore(
    (state) => state.harnessAssignments?.revision ?? -1,
  );
  const input = useMemo(
    () =>
      codexSpeedRouteInput({
        model,
        auto,
        capturedHarness,
        aiCreditsRouted,
        routeProfile,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      model,
      auto,
      capturedHarness,
      aiCreditsRouted,
      routeProfile,
      modelFactsVersion,
      harnessRevision,
    ],
  );
  const { states, skipsSilently, persistentAvailable } = useMemo(() => {
    const facts = resolveCodexSpeedRouteFacts(input);
    const now = Date.now();
    return {
      skipsSilently: !enabled || skipsUltraFastSilently(catalog, facts, now),
      persistentAvailable:
        chatRoute != null &&
        facts.routeProfile === 'codex-native' &&
        facts.modelSelection === 'explicit' &&
        input.model === chatRoute.runtimeModel &&
        supportsCodexPersistentEffort(catalog, chatRoute, now),
      states: codexSpeedChoiceStates({
        route: facts,
        status,
        options: deriveCodexSpeedOptions({
          catalog,
          route: facts,
          now,
        }),
      }),
    };
  }, [catalog, status, input, chatRoute, enabled]);

  return useMemo<CodexSpeedControl>(
    () => ({
      states,
      skipsSilently,
      persistentAvailable,
      status,
      refreshing,
      canRefresh:
        status !== 'loading' &&
        (status === 'unknown' ||
          error !== null ||
          states.ultrafast.shortReason === "Couldn't confirm availability"),
      refresh: (): void => {
        void refresh();
      },
      blockedReason: (speed) => codexSpeedBlockedReason(speed, states, status),
      downgrade: (speed) => codexSpeedDowngrade(speed, states, status),
    }),
    [
      states,
      skipsSilently,
      persistentAvailable,
      status,
      refreshing,
      error,
      refresh,
    ],
  );
}
