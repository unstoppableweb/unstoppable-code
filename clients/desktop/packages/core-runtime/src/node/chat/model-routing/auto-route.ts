import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isModelRoutingContextWarm,
  MODEL_ROUTING_MAX_CONTEXT_TOKENS,
  type AutoModelRoutingRequestV1,
  type AutoModelRoutingResponseV1,
  type ModelExecutionLane,
  type ModelRoutingAttributionV1,
  type ModelRoutingCurrentContext,
  type ModelRoutingHarness,
} from '@canopy/protocol/model-routing';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  buildDesktopRoutingCandidateSet,
  type DesktopCandidateModel,
} from './candidates';
import type { AutoModelResolution } from './resolve';
import {
  autoRouteThinkingLevel,
  buildAutoRoutingState,
  type AutoRouteRequest,
  type AutoRouteWorkspace,
} from './turn-state';

export interface AutoTurnResolution {
  modelId: string;
  harness: ModelRoutingHarness;
  durableLoss: boolean;
  attribution: ModelRoutingAttributionV1;
}

type NativeHarness = Exclude<ModelRoutingHarness, 'opencode'>;

export interface AutoRouteModelQuery {
  readonly openCode: boolean;
  readonly lane: ModelExecutionLane;
  readonly signedIn: ReadonlySet<ModelRoutingHarness>;
  readonly thinkingLevel: ThinkingLevel;
  readonly hasImages: boolean;
  readonly workOwner: WorkOwner | undefined;
}

export interface AutoRoutePorts {
  readonly wireModel: (model: string) => string | undefined;
  readonly harnessOfModel: (model: string) => string | undefined;
  readonly signedIn: (harness: NativeHarness) => Promise<boolean>;
  readonly models: (
    query: AutoRouteModelQuery,
  ) => Promise<readonly DesktopCandidateModel[]>;
  readonly resolve: (
    request: AutoModelRoutingRequestV1,
    options: { signal?: AbortSignal; workOwner?: WorkOwner },
  ) => Promise<AutoModelResolution>;
}

export interface AutoTurn {
  readonly request: AutoRouteRequest;
  readonly tab: PersistedChatTab;
  readonly openCode?: boolean;
  readonly lane: ModelExecutionLane;
  readonly fast: boolean;
  readonly defaults: Partial<Record<ModelRoutingHarness, string>>;
  readonly workspace: AutoRouteWorkspace;
  readonly signal?: AbortSignal;
  readonly workOwner?: WorkOwner;
  readonly confirmedNoCredits?: Promise<boolean>;
}

const CREDITS_READ_PENDING = Symbol('credits-read-pending');
const CONFIRMED_NO_CREDITS = Symbol('confirmed-no-credits');

export function hasPriorConversation(
  tab: PersistedChatTab,
  userMessageId: string,
): boolean {
  const { transcript } = tab;
  const stored =
    transcript?.messageCount ?? transcript?.committedMessageCount ?? 0;
  if (stored > 1) return true;
  return tab.messages.some(
    (message) =>
      message.id !== userMessageId &&
      (message.role === 'user' || message.role === 'assistant'),
  );
}

export function autoRouteHarness(
  tab: PersistedChatTab,
  userMessageId: string,
  harnessOfModel: AutoRoutePorts['harnessOfModel'],
): 'claude' | 'codex' | undefined {
  if (!hasPriorConversation(tab, userMessageId)) return undefined;
  const captured =
    tab.executionHarness ?? (tab.model ? harnessOfModel(tab.model) : undefined);
  return captured === 'claude' || captured === 'codex' ? captured : undefined;
}

function currentContextFor(
  tab: PersistedChatTab,
  userMessageId: string,
): ModelRoutingCurrentContext | undefined {
  const tokens = Math.round(tab.usage?.contextTokens ?? 0);
  if (tokens <= 0) return undefined;
  let lastActivityAt = 0;
  for (const message of tab.messages) {
    if (message.id === userMessageId) continue;
    lastActivityAt = Math.max(lastActivityAt, message.timestamp);
    for (const block of message.blocks) {
      if (
        block.type === 'turn_timer' &&
        typeof block.completedAt === 'number'
      ) {
        lastActivityAt = Math.max(lastActivityAt, block.completedAt);
      }
    }
  }
  if (lastActivityAt === 0) return undefined;
  return {
    tokens: Math.min(tokens, MODEL_ROUTING_MAX_CONTEXT_TOKENS),
    idleMs: Math.max(0, Date.now() - lastActivityAt),
  };
}

export async function routeAutoTurn(
  input: AutoTurn,
  ports: AutoRoutePorts,
): Promise<AutoTurnResolution | null> {
  const { request, tab, lane, confirmedNoCredits, signal, workOwner } = input;
  const openCode = input.openCode === true;
  const priorConversation = hasPriorConversation(tab, request.userMessageId);
  const currentContext = priorConversation
    ? currentContextFor(tab, request.userMessageId)
    : undefined;
  const capturedHarness = openCode
    ? 'opencode'
    : autoRouteHarness(tab, request.userMessageId, ports.harnessOfModel);
  const harnesses: ModelRoutingHarness[] = capturedHarness
    ? [capturedHarness]
    : ['claude', 'codex'];
  const signedIn = new Set<ModelRoutingHarness>();
  if (lane === 'provider_subscription') {
    await Promise.all(
      harnesses.map(async (harness) => {
        if (harness === 'opencode') return;
        if (await ports.signedIn(harness)) signedIn.add(harness);
      }),
    );
  }

  const state = buildAutoRoutingState({
    request,
    tab,
    workspace: input.workspace,
    fast: input.fast && !openCode,
  });
  if (openCode) delete state.mode.thinkingLevel;
  const candidateSet = buildDesktopRoutingCandidateSet({
    models: await ports.models({
      openCode,
      lane,
      signedIn,
      thinkingLevel: autoRouteThinkingLevel(request) ?? 'high',
      hasImages: state.attachmentCounts.images > 0,
      workOwner,
    }),
    lane,
    ...(capturedHarness ? { capturedHarness } : {}),
    authenticatedHarnesses: signedIn,
    defaultModelByHarness: input.defaults,
    ...(request.model ? { currentModelId: request.model } : {}),
  });
  const { fallbackModelId } = candidateSet;
  if (fallbackModelId === null) return null;

  const resolutionFromResponse = ({
    response,
    durableLoss,
  }: AutoModelResolution): AutoTurnResolution | null => {
    const selected = candidateSet.candidates.find(
      (candidate) => candidate.modelId === response.modelId,
    );
    if (!selected) return null;
    const selectedLocalId = candidateSet.localModelIdByWireId.get(
      selected.modelId,
    );
    if (selectedLocalId === undefined) return null;
    const benchmark = candidateSet.candidates.find(
      (candidate) =>
        candidate.harness === selected.harness && candidate.isDefault === true,
    );
    const benchmarkLocalId =
      benchmark === undefined
        ? undefined
        : candidateSet.localModelIdByWireId.get(benchmark.modelId);
    return {
      modelId: selectedLocalId,
      harness: selected.harness,
      durableLoss,
      attribution: {
        schemaVersion: 1,
        selectionMode: 'auto',
        outcome: response.outcome,
        executionLane: lane,
        ...(benchmarkLocalId ? { benchmarkModelId: benchmarkLocalId } : {}),
        selectedModelId: selectedLocalId,
        ...(selectedLocalId !== request.model &&
        isModelRoutingContextWarm(currentContext)
          ? { cacheMissContextTokens: currentContext.tokens }
          : {}),
        ...(response.routingCostUsd !== undefined
          ? { routingCostUsd: response.routingCostUsd }
          : {}),
        ...(response.routingCredits !== undefined
          ? { routingCredits: response.routingCredits }
          : {}),
        savings: {
          status: benchmarkLocalId ? 'incomplete_usage' : 'default_unavailable',
        },
      },
    };
  };

  const noCreditsResolution = (): AutoTurnResolution | null => {
    if (
      candidateSet.localModelIdByWireId.get(fallbackModelId) === request.model
    )
      return null;
    const response: AutoModelRoutingResponseV1 = {
      schemaVersion: 1,
      requestId: request.userMessageId,
      outcome: 'fallback',
      modelId: fallbackModelId,
      fallbackReason: 'insufficient_credits',
    };
    return resolutionFromResponse({ response, durableLoss: false });
  };

  const settledRead =
    confirmedNoCredits === undefined
      ? false
      : await Promise.race([
          confirmedNoCredits,
          Promise.resolve(CREDITS_READ_PENDING),
        ]);
  signal?.throwIfAborted();
  if (settledRead === true) return noCreditsResolution();

  const currentWireModelId = request.model
    ? (ports.wireModel(request.model) ?? request.model)
    : undefined;
  const routingRequest: AutoModelRoutingRequestV1 = {
    schemaVersion: 1,
    requestId: request.userMessageId,
    surface: 'desktop',
    ...(currentWireModelId ? { currentModelId: currentWireModelId } : {}),
    ...(currentContext ? { currentContext } : {}),
    fallbackModelId,
    ...(capturedHarness ? { capturedHarness } : {}),
    executionLane: lane,
    candidates: candidateSet.candidates,
    state,
  };
  const owner = workOwner ? { workOwner } : {};
  if (confirmedNoCredits === undefined || settledRead === false)
    return resolutionFromResponse(
      await ports.resolve(routingRequest, {
        ...(signal ? { signal } : {}),
        ...owner,
      }),
    );

  const abandonResolve = new AbortController();
  const resolving = ports.resolve(routingRequest, {
    signal: signal
      ? AbortSignal.any([signal, abandonResolve.signal])
      : abandonResolve.signal,
    ...owner,
  });
  const first = await Promise.race([
    resolving,
    confirmedNoCredits.then<AutoModelResolution | typeof CONFIRMED_NO_CREDITS>(
      (confirmed) => (confirmed ? CONFIRMED_NO_CREDITS : resolving),
    ),
  ]);
  if (first === CONFIRMED_NO_CREDITS) {
    resolving.catch(() => undefined);
    abandonResolve.abort();
    signal?.throwIfAborted();
    return noCreditsResolution();
  }
  return resolutionFromResponse(first);
}
