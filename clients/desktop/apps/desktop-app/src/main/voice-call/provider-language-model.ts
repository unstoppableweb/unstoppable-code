import { randomUUID } from 'node:crypto';
import {
  billedTurnRefusal,
  CHAT_CREDITS_REFUSAL_MESSAGES,
  chatCreditsPay,
  isWorkerHelperProxyLease,
  type WorkerAgentHelperRouteLease,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { HelperRouteLease } from '@canopy/core-runtime/node/agent/helpers';
import { BRAND } from '@canopy/brand/current';
import {
  buildAiCreditsRequiredError,
  clampThinkingLevelForModel,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  getExecutionHarnessForModel,
  getGatewayModelEntries,
  getModelSource,
  getProviderForModel,
  resolveModelAlias,
} from '@canopy/desktop-shared/types';
import {
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { findHandoffModelProblem } from '@canopy/desktop-shared/node/agent/handoff-summary-model';
import {
  HelperNoBillingSourceError,
  isHelperNoBillingSourceError,
} from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  isProviderNativelyAuthenticatedForRouting,
  peekProviderNativeAuthAvailability,
} from '../auth/provider-auth-state';
import { effectiveTabAiCreditsRouting } from '../agents/effective-ai-credits-routing';
import { hasUserSuppliedProviderCredential } from '../agents/user-supplied-credential';
import type * as WorkOwnerModule from '../agents/work-owner';
import {
  prepareSessionWorkOwner,
  resolveAiCreditsScopeOwner,
  resolveInvocationWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import {
  holdDaemonChatTurn,
  turnChatSessionKey,
} from '../account-proxy/daemon-chat-turns';
import { accountProxyConnectionRouting } from '../account-proxy/service';
import { checkedWorkOwner } from '../canopy-runtime/daemon-turn-credentials';
import {
  chatAccountChoice,
  chatAccountChoiceSettled,
  chatPinStanding,
  chatTurnWorkOwner,
  type ChatAccountChoice,
} from '../canopy-runtime/daemon-turn-route-lease';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { helperLeaseRoute } from '../lib/helper-proxy-ticket';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { readPreferencesFile } from '../lib/preferences-store';
import { allowsAutomaticCall } from '../local-only/policy';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import { VoiceReplyModelUnavailableError } from './conversation';

export interface ReplyModelChoice {
  readonly model: string;
  readonly onComputer: boolean;
}

function unconnectedCodexBlocked(): boolean {
  return (
    !allowsAutomaticCall('helpers.unconnected-codex') &&
    peekProviderNativeAuthAvailability().codex !== true
  );
}

export async function resolveReplyModel(): Promise<ReplyModelChoice | null> {
  const preferences = await readPreferencesFile();
  const model = preferences.voiceAgentModel ?? preferences.summaryModel;
  if (findHandoffModelProblem(model) !== undefined) return null;
  const harness = getExecutionHarnessForModel(model);
  if (harness !== 'claude' && harness !== 'codex') return null;
  if (harness === 'codex' && unconnectedCodexBlocked()) return null;
  return {
    model,
    onComputer: getModelSource(model) === 'ollama',
  };
}

export async function chatWorkOwner(scope: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<WorkOwner | undefined> {
  if (isBotProjectId(scope.workspaceId))
    return resolveAiCreditsScopeOwner(
      {
        kind: 'work',
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      { askOnce: true },
    );
  return (
    (await resolveSessionWorkOwner({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    })) ??
    (await resolveInvocationWorkOwner({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    }))
  );
}

type VoiceRouteRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'helper.route.resolve' }
>;
type VoiceRoute = NonNullable<VoiceRouteRequest['voice']>;
type VoiceInvocation = Awaited<ReturnType<typeof resolveHelperInvocation>>;

export interface VoiceRouteDeps {
  readonly workOwners: Pick<typeof WorkOwnerModule, 'prepareSessionWorkOwner'>;
  readonly accountChoice: typeof chatAccountChoice;
  readonly accountChoiceSettled: typeof chatAccountChoiceSettled;
  readonly pinStanding: typeof chatPinStanding;
  readonly codexOnProxy: (owner: WorkOwner) => Promise<boolean>;
  readonly resolveHelperInvocation: typeof resolveHelperInvocation;
  readonly creditsLackModel: typeof creditsLackModel;
  readonly nativeAuthenticated: (
    provider: 'claude' | 'codex',
  ) => Promise<boolean>;
  readonly hasOwnKey: typeof hasUserSuppliedProviderCredential;
  readonly policyBlocks: typeof isModelBlockedByStoredPolicy;
}

async function creditsLackModel(
  model: string,
  owner: WorkOwner,
): Promise<boolean> {
  if (
    !getGatewayModelEntries().some(({ origin }) => origin !== 'org-gateway') ||
    resolveGatewayModelEntry(resolveOwnerGatewayModelId(model, owner))
  )
    return false;
  return !(
    resolveModelAlias(model) === DEFAULT_CODEX_MODEL &&
    resolveGatewayModelEntry(DEFAULT_CREDITS_CODEX_MODEL) &&
    !(await isProviderNativelyAuthenticatedForRouting('codex', 'voice-reply'))
  );
}

async function codexOnProxy(owner: WorkOwner): Promise<boolean> {
  if ((await accountProxyConnectionRouting('codex')) === null) return false;
  const gateway = await getModelGatewayRequirementForOwner(
    owner,
    'voice-reply',
  );
  return gateway.kind === 'unrestricted';
}

const DESKTOP_VOICE_ROUTE_DEPS: VoiceRouteDeps = {
  workOwners: { prepareSessionWorkOwner },
  accountChoice: chatAccountChoice,
  accountChoiceSettled: chatAccountChoiceSettled,
  pinStanding: chatPinStanding,
  codexOnProxy,
  resolveHelperInvocation,
  creditsLackModel,
  nativeAuthenticated: (provider) =>
    isProviderNativelyAuthenticatedForRouting(provider, 'voice-reply'),
  hasOwnKey: hasUserSuppliedProviderCredential,
  policyBlocks: isModelBlockedByStoredPolicy,
};

async function voicePayer(
  { projectId, worktreeId, chatId, executionContext }: VoiceRoute['chat'],
  deps: VoiceRouteDeps,
): Promise<WorkOwner> {
  const { owner } = await chatTurnWorkOwner(
    { workspaceId: projectId, worktreeId, chatId },
    executionContext,
    deps.workOwners,
  );
  if (owner === undefined)
    throw new VoiceReplyModelUnavailableError(
      "Couldn't check who pays for this chat. Try again.",
    );
  try {
    return checkedWorkOwner({ owner }, executionContext);
  } catch {
    throw new VoiceReplyModelUnavailableError(
      "This chat's organization can't pay for it anymore. Start a new chat to talk.",
    );
  }
}

async function readingChoice<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof VoiceReplyModelUnavailableError) throw error;
    throw new VoiceReplyModelUnavailableError(
      "Couldn't read the account chosen for this chat. Try again.",
    );
  }
}

function turnScope({ projectId, worktreeId, chatId }: VoiceRoute['chat']): {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
} {
  return { workspaceId: projectId, worktreeId, chatId };
}

async function holdAccountChoice(
  model: string,
  chat: VoiceRoute['chat'],
  signal: AbortSignal,
  deps: VoiceRouteDeps,
): Promise<() => void> {
  const scope = turnScope(chat);
  const settled = (provider: 'claude' | 'codex'): Promise<boolean> =>
    deps.accountChoiceSettled({ provider, scope }, signal);
  if (
    !(await settled('claude')) ||
    (getProviderForModel(model) === 'codex' && !(await settled('codex')))
  )
    throw new VoiceReplyModelUnavailableError(
      "This chat's account changes when its current reply ends. Try again then.",
    );
  signal.throwIfAborted();
  const replyOver = holdDaemonChatTurn(turnChatSessionKey(scope));
  const release = (): void => {
    signal.removeEventListener('abort', release);
    replyOver();
  };
  signal.addEventListener('abort', release, { once: true });
  return release;
}

async function voiceAccountChoice(
  model: string,
  { chat, chatProvider }: VoiceRoute,
  deps: VoiceRouteDeps,
): Promise<ChatAccountChoice | undefined> {
  const scope = turnScope(chat);
  if (getProviderForModel(model) !== 'codex')
    return deps.accountChoice({ provider: 'claude', scope });
  if (chatProvider !== 'codex') {
    const claude = await deps.accountChoice({ provider: 'claude', scope });
    if (claude?.ownLogin) return claude;
  }
  return deps.accountChoice({ provider: 'codex', scope });
}

async function requireOwnLogin(
  onProxy: boolean,
  deps: VoiceRouteDeps,
): Promise<void> {
  if (!(await deps.nativeAuthenticated('claude')))
    throw new HelperNoBillingSourceError('claude');
  if (onProxy)
    throw new VoiceReplyModelUnavailableError(
      'This chat uses your Claude login, not the account proxy. Choose a Claude model in Settings, Voice.',
    );
}

async function subscriptionRefusal(
  invocation: VoiceInvocation,
  ownLogin: boolean,
  workspaceId: string | undefined,
  deps: VoiceRouteDeps,
): Promise<Error | undefined> {
  const { harness } = invocation;
  if (invocation.modelGatewayRouted) return undefined;
  if (ownLogin)
    await requireOwnLogin(invocation.accountProxyRouted === true, deps);
  if (
    invocation.providerType !== harness ||
    invocation.aiCreditsRouted ||
    invocation.accountProxyRouted ||
    deps.hasOwnKey(harness, workspaceId) ||
    (await deps.nativeAuthenticated(harness))
  )
    return undefined;
  return new HelperNoBillingSourceError(harness);
}

async function resolveCreditsInvocation(
  { model, workspaceId }: VoiceRouteRequest,
  { activatedAt, untilReset }: NonNullable<VoiceRoute['chatCredits']>,
  { chat: { executionContext }, chatProvider }: VoiceRoute,
  owner: WorkOwner,
  signal: AbortSignal,
  deps: VoiceRouteDeps,
): Promise<VoiceInvocation> {
  const refusal = (): VoiceReplyModelUnavailableError =>
    new VoiceReplyModelUnavailableError(
      CHAT_CREDITS_REFUSAL_MESSAGES[
        billedTurnRefusal('billing_ai_credits_unavailable', executionContext)
      ],
    );
  const stillChosen =
    effectiveTabAiCreditsRouting(
      {
        active: true,
        scope: untilReset ? 'session' : 'persistent',
        activatedAt,
      },
      chatProvider,
    ) !== undefined;
  let invocation: VoiceInvocation;
  try {
    invocation = await deps.resolveHelperInvocation(
      model,
      stillChosen
        ? { active: true, scope: 'persistent', activatedAt }
        : undefined,
      {
        workOwner: owner,
        ...(workspaceId !== undefined && { workspaceId }),
        personalGatewaySwap: false,
        retainRoutesUntilDisposed: true,
        retainGatewayRoutes: true,
        signal,
      },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (
      isHelperNoBillingSourceError(error) ||
      (error instanceof Error &&
        error.message === buildAiCreditsRequiredError(BRAND.displayName))
    )
      throw refusal();
    throw error;
  }
  if (invocation.aiCreditsRouted) return invocation;
  invocation.dispose();
  signal.throwIfAborted();
  if (stillChosen && (await deps.creditsLackModel(model, owner)))
    throw new VoiceReplyModelUnavailableError(
      "The model voice uses isn't available with credits. Choose another model in Settings, Voice.",
    );
  throw refusal();
}

const VOICE_ACCOUNT_WAIT_MS = 60_000;

async function resolveVoiceInvocation(
  request: VoiceRouteRequest,
  voice: VoiceRoute,
  owner: WorkOwner,
  signal: AbortSignal,
  deps: VoiceRouteDeps,
): Promise<VoiceInvocation> {
  const { model, workspaceId } = request;
  const choice = await readingChoice(signal, () =>
    voiceAccountChoice(model, voice, deps),
  );
  const ownLogin = choice?.ownLogin === true;
  if (
    voice.chatCredits &&
    chatCreditsPay({
      choseCredits: true,
      choseSubscription: voice.chatSubscription === true,
      usesOwnLogin: ownLogin && voice.chatProvider !== 'codex',
      creditsForEveryChat: false,
    })
  )
    return resolveCreditsInvocation(
      request,
      voice.chatCredits,
      voice,
      owner,
      signal,
      deps,
    );
  if (
    ownLogin &&
    getProviderForModel(model) === 'codex' &&
    (await deps.codexOnProxy(owner))
  )
    await requireOwnLogin(true, deps);
  const subscription = voice.chatSubscription === true || ownLogin;
  const invoke = async (): Promise<VoiceInvocation> => {
    let invocation: VoiceInvocation | undefined;
    try {
      invocation = await deps.resolveHelperInvocation(model, undefined, {
        workOwner: owner,
        ...(workspaceId !== undefined && { workspaceId }),
        ...(subscription && { subscriptionBillingOverride: true }),
        ...(choice && { accountProxyParentSessionId: choice.key }),
        retainRoutesUntilDisposed: true,
        retainGatewayRoutes: true,
        signal,
      });
      if (choice && !ownLogin && invocation.accountProxyRouted) {
        const standing = await deps.pinStanding(
          { provider: invocation.harness, scope: turnScope(voice.chat) },
          VOICE_ACCOUNT_WAIT_MS,
        );
        if (standing === 'limited')
          throw new VoiceReplyModelUnavailableError(
            'The account chosen for this chat is at its limit. Try again later, or choose another account below the message box.',
          );
        if (standing !== 'serves')
          throw new Error('The pinned account cannot take this reply.');
      }
      return invocation;
    } catch (error) {
      invocation?.dispose();
      signal.throwIfAborted();
      if (
        !choice ||
        isHelperNoBillingSourceError(error) ||
        error instanceof VoiceReplyModelUnavailableError
      )
        throw error;
      if (ownLogin && !(await deps.nativeAuthenticated('claude')))
        throw new HelperNoBillingSourceError('claude');
      throw new VoiceReplyModelUnavailableError(
        "Voice couldn't use the account chosen for this chat. Try again, or choose another account below the message box.",
      );
    }
  };
  if (subscription) {
    const invocation = await invoke();
    try {
      const refusal = await subscriptionRefusal(
        invocation,
        ownLogin,
        workspaceId,
        deps,
      );
      if (refusal) throw refusal;
      return invocation;
    } catch (error) {
      invocation.dispose();
      throw error;
    }
  }
  return invoke();
}

async function leaseVoiceRoute(
  request: VoiceRouteRequest,
  voice: VoiceRoute,
  workOwner: WorkOwner,
  signal: AbortSignal,
  deps: VoiceRouteDeps,
): Promise<[WorkerAgentHelperRouteLease, HelperRouteLease]> {
  const { model } = request;
  const invocation = await resolveVoiceInvocation(
    request,
    voice,
    workOwner,
    signal,
    deps,
  );
  try {
    signal.throwIfAborted();
    const runModel = invocation.resolvedModel;
    if (runModel === undefined)
      throw new VoiceReplyModelUnavailableError(
        "Your AI gateway doesn't offer the model voice uses.",
      );
    if (invocation.harness === 'codex' && unconnectedCodexBlocked())
      throw new VoiceReplyModelUnavailableError(
        "The model voice would use runs on Codex, which isn't connected.",
      );
    if (runModel !== model && (await deps.policyBlocks(runModel, workOwner)))
      throw new VoiceReplyModelUnavailableError(
        "Your organization's model policy doesn't allow the model voice uses.",
      );
    signal.throwIfAborted();
    const route = {
      ...helperLeaseRoute(randomUUID(), invocation),
      workOwner,
    };
    const { dispose, ...lease } = invocation;
    if (!route.aiCreditsRouted && !route.accountProxyRouted)
      return [route, { ...lease, release: dispose }];
    if (!isWorkerHelperProxyLease(route))
      throw new Error('The voice route cannot be leased.');
    return [
      {
        ...route,
        thinkingLevel: clampThinkingLevelForModel(
          voice.thinkingLevel,
          runModel,
          undefined,
          invocation.aiCreditsRouted,
        ),
      },
      { ...lease, release: dispose },
    ];
  } catch (error) {
    invocation.dispose();
    throw error;
  }
}

const VOICE_REPLY_LIMIT_MS = 90_000;

async function leaseHeldVoiceRoute(
  request: VoiceRouteRequest,
  signal: AbortSignal,
  deps: VoiceRouteDeps,
): Promise<[WorkerAgentHelperRouteLease, HelperRouteLease]> {
  const { model, voice } = request;
  if (!voice) throw new Error('This request is not for a voice reply.');
  const workOwner = await voicePayer(voice.chat, deps);
  signal.throwIfAborted();
  const replyOver = await readingChoice(signal, () =>
    holdAccountChoice(model, voice.chat, signal, deps),
  );
  try {
    const [route, lease] = await leaseVoiceRoute(
      request,
      voice,
      workOwner,
      signal,
      deps,
    );
    const release = (): void => {
      clearTimeout(limit);
      try {
        lease.release();
      } finally {
        replyOver();
      }
    };
    const limit = setTimeout(release, VOICE_REPLY_LIMIT_MS);
    limit.unref?.();
    return [route, { ...lease, release }];
  } catch (error) {
    replyOver();
    throw error;
  }
}

export async function answerVoiceRoute(
  request: VoiceRouteRequest,
  signal: AbortSignal,
  deps: VoiceRouteDeps = DESKTOP_VOICE_ROUTE_DEPS,
): Promise<{
  result: WorkerAgentHostResult;
  lease?: [string, HelperRouteLease];
}> {
  try {
    const [route, lease] = await leaseHeldVoiceRoute(request, signal, deps);
    return {
      result: { status: 'route', route },
      lease: [route.leaseId, lease],
    };
  } catch (error) {
    if (
      !(error instanceof VoiceReplyModelUnavailableError) &&
      !isHelperNoBillingSourceError(error)
    )
      throw error;
    return {
      result: { status: 'failure', message: error.message, voiceRefused: true },
    };
  }
}
