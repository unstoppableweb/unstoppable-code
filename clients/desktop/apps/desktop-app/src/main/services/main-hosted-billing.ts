import { CREDITS_CANNOT_PAY_MESSAGE } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import { billedProviderFor } from '@canopy/desktop-shared/ai-credits-routing-state';
import { helperNoBillingSourceMessage } from '@canopy/desktop-shared/helper-no-billing-source-message';
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  hasHydratedGatewayCatalog,
  resolveModelAlias,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  chatTurnBillingChoice,
  type CoreChatTurnComposerBilling,
} from '@canopy/protocol/canopy-core';
import {
  accountProxyChatUsesNativeSignIn,
  prepareAccountProxyChatRoutes,
} from '../account-proxy/chat-pins-lazy';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import {
  getAiCreditsRoutingContextWithStatus,
  isAiCreditsChosenOverAccountProxy,
  resolveAiCreditsRoutingDecision,
  type AiCreditsRoutingAttempt,
} from '../agents/ai-credits-routing';
import { effectiveTabAiCreditsRouting } from '../agents/effective-ai-credits-routing';
import { limitIsOfAnotherLogin } from '../agents/claude-limit-login';
import { hasUserSuppliedProviderCredential } from '../agents/user-supplied-credential';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { BILLING_CHANGED_MESSAGE } from '../canopy-runtime/daemon-chat-send-launch';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';

const READER = 'main-hosted-billing';

const billingChangedMessage = (send: ChatSendMessageRequest): string =>
  send.resumesInterruptedTurn === true
    ? 'What pays for this chat changed after you pressed Resume, so nothing was sent. Check the provider shown below the message box, then press Resume again.'
    : BILLING_CHANGED_MESSAGE;

export function takeStatedBilling(request: ChatSendMessageRequest): {
  readonly request: ChatSendMessageRequest;
  readonly billing: CoreChatTurnComposerBilling | undefined;
} {
  if (request.billing === undefined) return { request, billing: undefined };
  const { billing, ...unstated } = request;
  return { request: unstated, billing };
}

async function aiCreditsRefusal(
  send: ChatSendMessageRequest,
): Promise<string | undefined> {
  const provider = billedProviderFor(send.providerType, send.executionHarness);
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  const { projectId, worktreeId, chatId } = send;
  const sessionId = buildChatSessionKey(projectId, worktreeId, chatId);
  if (provider === 'claude') await prepareAccountProxyChatRoutes(provider);
  const usesSubscription =
    send.subscriptionBillingOverride === true ||
    accountProxyChatUsesNativeSignIn(provider, sessionId);
  const signedIn = (): Promise<boolean> =>
    isProviderNativelyAuthenticatedForRouting(provider, READER);
  const decision = await resolveAiCreditsRoutingDecision(
    send.aiCreditsRouting,
    provider,
    signedIn,
    usesSubscription,
    undefined,
    limitIsOfAnotherLogin(provider, projectId),
  );
  const modeUnread =
    decision.kind === 'native' && !usesSubscription && !(await signedIn());
  if (decision.kind !== 'route' && !modeUnread) return undefined;
  const attempt: AiCreditsRoutingAttempt =
    decision.kind === 'route' ? decision.attempt : { reason: 'no-native-auth' };
  if (
    attempt.reason === 'no-native-auth' &&
    hasUserSuppliedProviderCredential(provider, projectId)
  )
    return undefined;
  const owner = await resolveAiCreditsScopeOwner({
    kind: 'work',
    projectId,
    worktreeId,
    chatId,
  });
  const gateway = await getModelGatewayRequirementForOwner(owner, READER);
  if (gateway.kind !== 'unrestricted') return undefined;
  const model =
    send.model === undefined
      ? undefined
      : resolveOwnerGatewayModelId(send.model, owner);
  if (
    !isAiCreditsChosenOverAccountProxy(
      effectiveTabAiCreditsRouting(send.aiCreditsRouting, provider),
      usesSubscription,
    ) &&
    (await previewAccountProxySessionRoute({
      harness: provider,
      model,
      sessionId,
      resolveWorkOwner: () => Promise.resolve(owner),
    }).catch((error: unknown) => {
      if (modeUnread) return false;
      throw error;
    }))
  )
    return undefined;
  const selected =
    attempt.modelId ??
    model ??
    (provider === 'claude'
      ? DEFAULT_CLAUDE_MODEL
      : DEFAULT_CREDITS_CODEX_MODEL);
  const entry =
    resolveGatewayModelEntry(selected) ??
    (resolveModelAlias(selected) === DEFAULT_CODEX_MODEL && !(await signedIn())
      ? resolveGatewayModelEntry(DEFAULT_CREDITS_CODEX_MODEL)
      : undefined);
  if (entry?.origin === 'org-gateway') return undefined;
  if (
    !entry &&
    (attempt.reason !== 'no-native-auth' || hasHydratedGatewayCatalog())
  )
    return undefined;
  const { context, degraded } = await getAiCreditsRoutingContextWithStatus({
    owner,
  });
  const eligible = context?.creditsEligible === true;
  if (eligible && !modeUnread) return billingChangedMessage(send);
  return attempt.reason === 'no-native-auth' &&
    (eligible || degraded || context?.creditsEligibilityKnown === false)
    ? helperNoBillingSourceMessage(provider)
    : undefined;
}

async function assertCreditsPay(send: ChatSendMessageRequest): Promise<void> {
  const provider = billedProviderFor(send.providerType, send.executionHarness);
  if (provider !== 'claude' && provider !== 'codex') return;
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const launchReadsItAgain = (): undefined => undefined;
  const unserved = await unservedTurnBilling(
    provider,
    send,
    send.model ?? '',
  ).catch(launchReadsItAgain);
  if (unserved === 'credits_cannot_pay')
    throw new MessageRefusedBeforeSaveError(CREDITS_CANNOT_PAY_MESSAGE);
}

export async function assertStatedPayer(
  send: ChatSendMessageRequest,
  { choice, displayed }: CoreChatTurnComposerBilling,
): Promise<void> {
  const choseCredits = choice.kind === 'ai_credits';
  const now = chatTurnBillingChoice(send, Date.now());
  const choiceMoved = choseCredits !== (now?.kind === 'ai_credits');
  if (choiceMoved)
    throw new MessageRefusedBeforeSaveError(billingChangedMessage(send));
  if (choseCredits) await assertCreditsPay(send);
  if (displayed === 'ai_credits') return;
  if (displayed === 'pending' && choseCredits) return;
  const refusal = await aiCreditsRefusal(send);
  if (refusal !== undefined) throw new MessageRefusedBeforeSaveError(refusal);
}
