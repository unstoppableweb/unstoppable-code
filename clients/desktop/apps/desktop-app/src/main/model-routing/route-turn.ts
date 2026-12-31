import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type {
  ModelExecutionLane,
  ModelRoutingHarness,
} from '@canopy/protocol/model-routing';
import {
  routeAutoTurn,
  type AutoRouteModelQuery,
  type AutoTurnResolution,
  type DesktopCandidateModel,
} from '@canopy/core-runtime/node/chat/model-routing';
import { assertAutoRoutingCodexSpeed } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  AI_GATEWAY_MODELS,
  CLAUDE_MODELS,
  CODEX_MODELS,
  getEffectiveSupportedThinkingLevelsForModel,
  getExecutionHarnessForModel,
  getModelDescription,
  getModelDisplayName,
  getModelSource,
  type ChatModel,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  isGatewayRoutableModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isCodexModelAvailableToAccount } from '@canopy/desktop-shared/lib/default-model-lane';
import { isOpenCodeGatewayRouteSupported } from '@canopy/desktop-shared/lib/opencode-gateway-models';
import { getAiCreditsRoutingContextWithStatus } from '../agents/ai-credits-routing';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import { getFeatureFlagService } from '../feature-flags/service';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { readCodexAccountModelIds } from './codex-account-models';
import { resolveDesktopAutoModel } from './client';

export type DesktopAutoTurnResolution = AutoTurnResolution;

function startConfirmedNoCreditsRead(owner: WorkOwner): Promise<boolean> {
  return getAiCreditsRoutingContextWithStatus({ owner })
    .then(
      ({ context, degraded }) =>
        !degraded &&
        context !== null &&
        context.creditsEligibilityKnown &&
        !context.creditsEligible,
    )
    .catch(() => false);
}

function uniqueModels(): ChatModel[] {
  return Array.from(
    new Set([...CLAUDE_MODELS, ...CODEX_MODELS, ...AI_GATEWAY_MODELS]),
  );
}

function defaultsForSurface(
  preferences: PreferencesData,
  standalone: boolean,
): Partial<Record<ModelRoutingHarness, string>> {
  const defaults = standalone
    ? preferences.defaultChatModelByProvider
    : preferences.defaultWorktreeModelByProvider;
  return {
    claude: defaults.claude.model,
    codex: defaults.codex.model,
    opencode: defaults.opencode?.model,
  };
}

const RECENT_MESSAGES_WAIT_MS = 2_000;

async function withRecentMessages(
  tab: PersistedChatTab,
  { projectId, worktreeId, chatId }: ChatSendMessageRequest,
  signal: AbortSignal | undefined,
): Promise<PersistedChatTab> {
  const { transcript } = tab;
  if (tab.messages.length > 0 || (transcript?.committedMessageCount ?? 0) <= 1)
    return tab;
  const deadline = AbortSignal.timeout(RECENT_MESSAGES_WAIT_MS);
  const deadlineAt = new Date(
    Date.now() + RECENT_MESSAGES_WAIT_MS,
  ).toISOString();
  try {
    const [
      { getDesktopCanopyRuntime },
      { desktopChatReader },
      { daemonTranscriptPage },
    ] = await Promise.all([
      import('../canopy-runtime/desktop-runtime-access'),
      import('../canopy-runtime/desktop-runtime-identity'),
      import('../canopy-runtime/daemon-chat-view'),
    ]);
    const page = await readRepeatingWhileBusy(
      () =>
        getDesktopCanopyRuntime().query(
          'core.chat.transcript.page',
          { scope: { workspaceId: projectId, worktreeId, chatId } },
          {
            caller: desktopChatReader('model-routing'),
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          },
        ),
      deadlineAt,
    );
    return { ...tab, messages: daemonTranscriptPage(page).messages };
  } catch (error) {
    signal?.throwIfAborted();
    logMainProcessWarn(
      `[model-routing] Auto routes chat ${chatId} without its recent messages: the read ${
        deadline.aborted
          ? `took over ${RECENT_MESSAGES_WAIT_MS / 1_000} s`
          : `failed (${error instanceof Error ? error.name : typeof error})`
      }`,
    );
    return tab;
  }
}

function readsFast(request: ChatSendMessageRequest): boolean {
  const speed =
    readCodexSpeedRecord(request.modelConfig, request.codexFastModeEnabled) ??
    DEFAULT_CODEX_SPEED;
  assertAutoRoutingCodexSpeed(speed);
  return speed === 'fast';
}

async function candidateModels(
  query: AutoRouteModelQuery,
): Promise<DesktopCandidateModel[]> {
  const { openCode, lane, signedIn, thinkingLevel, hasImages, workOwner } =
    query;
  const codexAccountModels = signedIn.has('codex')
    ? await readCodexAccountModelIds()
    : null;
  const models = await Promise.all(
    uniqueModels().map(async (id) => {
      const route = resolveGatewayModelEntry(id);
      const harness = openCode ? 'opencode' : getExecutionHarnessForModel(id);
      if (harness !== 'claude' && harness !== 'codex' && harness !== 'opencode')
        return null;
      if (!openCode && harness === 'opencode') return null;
      if (
        openCode &&
        (!route ||
          route.origin === 'org-gateway' ||
          !isOpenCodeGatewayRouteSupported(route) ||
          (hasImages && route.supportsImages !== true))
      )
        return null;
      const source = getModelSource(id);
      return {
        id,
        wireModelId: resolveGatewayModelEntry(id)?.gatewayId ?? id,
        label: getModelDisplayName(id),
        description: getModelDescription(id),
        harness,
        native:
          !openCode &&
          source === `${harness}-managed` &&
          (harness !== 'codex' ||
            isCodexModelAvailableToAccount(id, codexAccountModels)),
        gateway: isGatewayRoutableModel(id),
        supportsThinking:
          openCode ||
          getEffectiveSupportedThinkingLevelsForModel(
            id,
            lane === 'ai_credits',
            harness,
            harness,
          ).includes(thinkingLevel),
        blocked: await isModelBlockedByStoredPolicy(id, workOwner),
      };
    }),
  );
  return models.filter((model) => model !== null);
}

export async function routeDesktopAutoTurn(input: {
  request: ChatSendMessageRequest;
  tab: PersistedChatTab;
  preferences: PreferencesData;
  standalone: boolean;
  workspace: 'single-repo' | 'multi-repo' | 'cowork';
  signal?: AbortSignal;
  workOwner?: WorkOwner;
}): Promise<DesktopAutoTurnResolution | null> {
  const { request, signal, workOwner } = input;
  const openCode =
    input.tab.executionHarness === 'opencode' ||
    input.tab.providerType === 'opencode' ||
    request.executionHarness === 'opencode';
  const currentRoute = request.model
    ? resolveGatewayModelEntry(request.model)
    : undefined;
  if (openCode && (!currentRoute || currentRoute.origin === 'org-gateway'))
    return null;
  const lane: ModelExecutionLane =
    openCode || request.aiCreditsRouting
      ? 'ai_credits'
      : 'provider_subscription';
  const confirmedNoCredits =
    lane === 'provider_subscription' &&
    workOwner !== undefined &&
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key,
    )
      ? startConfirmedNoCreditsRead(workOwner)
      : undefined;
  return routeAutoTurn(
    {
      request,
      tab: await withRecentMessages(input.tab, request, signal),
      openCode,
      lane,
      fast: readsFast(request),
      defaults: defaultsForSurface(input.preferences, input.standalone),
      workspace: input.workspace,
      ...(signal ? { signal } : {}),
      ...(workOwner ? { workOwner } : {}),
      ...(confirmedNoCredits ? { confirmedNoCredits } : {}),
    },
    {
      wireModel: (model) => resolveGatewayModelEntry(model)?.gatewayId,
      harnessOfModel: (model) => getExecutionHarnessForModel(model),
      signedIn: (harness) =>
        isProviderNativelyAuthenticatedForRouting(
          harness,
          'auto-model-routing',
        ),
      models: candidateModels,
      resolve: resolveDesktopAutoModel,
    },
  );
}
