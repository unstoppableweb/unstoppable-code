import { isCodexSignInVariable } from '@canopy/core-runtime/user-environment';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE as OWN_RESUME_ACCOUNT_UNKNOWN,
  CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE as OWN_RESUME_OTHER_ACCOUNT,
  chatTurnBillingChoice,
  coreChatAccountKey,
  resumesAfterSignIn,
  WorkerAgentTurnChatRoutingSchema,
} from '@canopy/protocol/canopy-core';
import { runsLocalModel } from './chat-send-route-facts';
import type { HostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import { SERVICE_BUSY_SEND_MESSAGE } from './service-overload-repeat';

export const OWN_RESUME_SETTINGS_UNREAD =
  "This chat's settings cannot be read here yet. Send it a message first.";
export const OWN_RESUME_WOULD_SPEND_CREDITS =
  'AI Credits could pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';

export const OWN_RESUME_WOULD_USE_PROXY =
  'Your account proxy would pay for this reply now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
export const OWN_RESUME_OTHER_PAYER =
  'This reply would not run on your own sign-in now, so it was not continued. Nothing was sent. Send a message in the chat to continue.';
export const OWN_RESUME_SERVICE_OLDER =
  "The background service is older than the app, so it can't check which account this reply would run on. Nothing was sent. Restart the app, then resume again.";

const BILLING_FIELDS = [
  'aiCreditsRouting',
  'subscriptionBillingOverride',
] as const;

const RESUMES_ON_ANY_ACCOUNT: ReadonlySet<string> = new Set([
  'usage_limit',
  'app_shutdown',
]);

export const OWN_RETRY_OTHER_ACCOUNT = 'Your account or organization changed.';
export const OWN_RETRY_ACCOUNT_UNKNOWN =
  "It isn't known which account is signed in now.";

interface OwnResume {
  readonly pausedAccount: string | undefined;
  readonly retries?: true;
}

const ownResumes = new WeakMap<ChatSendMessageRequest, OwnResume>();

export function asOwnUsageResume(
  request: ChatSendMessageRequest,
  pausedAccount?: string,
): ChatSendMessageRequest {
  ownResumes.set(request, { pausedAccount });
  return request;
}

export function asOwnRetry(
  request: ChatSendMessageRequest,
  failedAccount: string | undefined,
): ChatSendMessageRequest {
  ownResumes.set(request, { pausedAccount: failedAccount, retries: true });
  return request;
}

export function ownRetryForDaemon(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest | undefined {
  const own = ownResumes.get(request);
  return own?.retries && own.pausedAccount !== undefined
    ? asOwnRetry(
        { ...request, resumesInterruptedTurn: true },
        own.pausedAccount,
      )
    : undefined;
}

export function namesResumeAccount(request: ChatSendMessageRequest): boolean {
  const { providerType } = request;
  return (
    (providerType === 'claude' || providerType === 'codex') &&
    coreChatAccountKey(providerType, ownResumes.get(request)?.pausedAccount) !==
      undefined
  );
}

export async function accountRefusalOfInAppToolSignInResume(
  request: ChatSendMessageRequest,
): Promise<string | undefined> {
  if (
    request.autoResume?.reason !== 'auth_recovery' ||
    ownResumes.get(request)?.pausedAccount === undefined
  )
    return undefined;
  const account = await accountToKeep(request);
  return 'refusal' in account ? account.refusal : undefined;
}

export function isOwnUsageResume(request: ChatSendMessageRequest): boolean {
  const own = ownResumes.get(request);
  const reason = request.autoResume?.reason;
  return (
    own !== undefined &&
    request.resumesInterruptedTurn === true &&
    request.remoteInput !== true &&
    (own.retries
      ? request.autoResume === undefined
      : reason !== undefined &&
        (RESUMES_ON_ANY_ACCOUNT.has(reason) || resumesAfterSignIn(reason)))
  );
}

async function signedInAccount({
  providerType: provider,
  projectId,
}: ChatSendMessageRequest): Promise<string | undefined> {
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  if (provider === 'codex') {
    const { getEnhancedEnv } = await import('../pipelines/config-paths');
    const env = getEnhancedEnv({
      environment: { runtime: 'agent', workspaceId: projectId },
    });
    if (Object.keys(env).some(isCodexSignInVariable)) return undefined;
  }
  const auth = await import('../auth/provider-auth-state');
  const read =
    provider === 'claude'
      ? auth.getCachedClaudeAuthStatusObserved
      : auth.getCachedCodexAuthStatusObserved;
  const status = await read('own-resume', { forceRefresh: true });
  return status.probeFailed === true ||
    auth.deriveProviderAccountKey(provider, status) === null
    ? undefined
    : coreChatAccountKey(provider, status.accountEmail);
}

async function accountToKeep(
  request: ChatSendMessageRequest,
): Promise<
  { readonly refusal: string } | { readonly expectedAccount?: string }
> {
  const own = ownResumes.get(request);
  if (!own?.retries && !resumesAfterSignIn(request.autoResume?.reason))
    return {};
  if (!own?.retries && runsLocalModel(request, request.model)) return {};
  const { providerType } = request;
  const before =
    providerType === 'claude' || providerType === 'codex'
      ? coreChatAccountKey(providerType, own?.pausedAccount)
      : undefined;
  const now = before && (await signedInAccount(request).catch(() => undefined));
  if (!before || !now)
    return {
      refusal: own?.retries
        ? OWN_RETRY_ACCOUNT_UNKNOWN
        : OWN_RESUME_ACCOUNT_UNKNOWN,
    };
  if (before === now) return { expectedAccount: before };
  return {
    refusal: own?.retries ? OWN_RETRY_OTHER_ACCOUNT : OWN_RESUME_OTHER_ACCOUNT,
  };
}

export function withoutBillingChoice(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    ...sent
  } = request;
  void _credits;
  void _subscription;
  return sent;
}

export async function withStatedTools(
  request: ChatSendMessageRequest,
  read: HostedTurnSettings,
): Promise<ChatSendMessageRequest | undefined> {
  if (read.status !== 'read') return undefined;
  const [{ toolsAllowed }, { isCoworkWorkspace }] = await Promise.all([
    import('../lib/stored-send-settings'),
    import('../lib/workspace-registry'),
  ]);
  return {
    ...request,
    ...(!isCoworkWorkspace(request.projectId) && { planMode: undefined }),
    deferredToolsAllowed: toolsAllowed(request, read) ?? true,
  };
}

export async function ownResumeSend(request: ChatSendMessageRequest): Promise<
  | { readonly refusal: string }
  | {
      readonly send: ChatSendMessageRequest;
      readonly expectedAccount?: string;
    }
> {
  const account = await accountToKeep(request);
  if ('refusal' in account) return account;
  const { readHostedTurnSettings } =
    await import('./daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(request, {
    includeBillingChoice: true,
  });
  if (read.status === 'unread' && read.busy)
    return { refusal: SERVICE_BUSY_SEND_MESSAGE };
  const refusal = await payerRefusal(
    request,
    read,
    'expectedAccount' in account && account.expectedAccount !== undefined,
  );
  if (refusal !== undefined) return { refusal };
  const send = await withStatedTools(withoutBillingChoice(request), read);
  return send ? { send, ...account } : { refusal: OWN_RESUME_SETTINGS_UNREAD };
}

async function ownLoginRefusal(
  request: ChatSendMessageRequest,
  stored: Extract<HostedTurnSettings, { status: 'read' }>['stored'],
  namesAccount: boolean,
): Promise<string | undefined> {
  const { projectId, worktreeId, chatId, providerType, model } = request;
  if (providerType !== 'claude' && providerType !== 'codex') return undefined;
  const [{ chatTurnPayer }, { hasUserSuppliedProviderCredential }] =
    await Promise.all([
      import('./electron-daemon-owner'),
      import('../agents/user-supplied-credential'),
    ]);
  const payer = await chatTurnPayer(providerType, model ?? '', {
    projectId,
    worktreeId,
    chatId,
    chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
      stored.aiCreditsRouting,
    ).data,
    subscriptionBillingOverride: stored.subscriptionBillingOverride,
  }).catch(() => undefined);
  if (payer === undefined) return OWN_RESUME_SETTINGS_UNREAD;
  if (payer === 'account_proxy') return OWN_RESUME_WOULD_USE_PROXY;
  if (!namesAccount) return undefined;
  if (payer === 'ai_credits') return OWN_RESUME_WOULD_SPEND_CREDITS;
  return payer !== 'subscription' ||
    hasUserSuppliedProviderCredential(providerType, projectId)
    ? OWN_RESUME_OTHER_PAYER
    : undefined;
}

async function payerRefusal(
  request: ChatSendMessageRequest,
  read: HostedTurnSettings,
  namesAccount: boolean,
): Promise<string | undefined> {
  const [
    { isAiCreditsChosenOverAccountProxy },
    { billedProviderFor, effectiveTabAiCreditsRouting },
  ] = await Promise.all([
    import('../agents/ai-credits-routing'),
    import('../agents/effective-ai-credits-routing'),
  ]);
  if (
    read.status !== 'read' ||
    BILLING_FIELDS.some(
      (field) =>
        !read.answered.includes(field) || read.unreadable.includes(field),
    )
  )
    return OWN_RESUME_SETTINGS_UNREAD;
  const ownLogin = (): Promise<string | undefined> =>
    namesAccount || request.autoResume?.reason !== 'app_shutdown'
      ? ownLoginRefusal(request, read.stored, namesAccount)
      : Promise.resolve(undefined);
  const saved = chatTurnBillingChoice(read.stored, Date.now())?.kind;
  if (saved === 'subscription') return ownLogin();
  const everyChat = isAiCreditsChosenOverAccountProxy(undefined);
  const creditsPay = saved !== 'default' || everyChat;
  const appWouldPayCredits =
    request.subscriptionBillingOverride !== true &&
    (everyChat ||
      effectiveTabAiCreditsRouting(
        read.stored.aiCreditsRouting,
        billedProviderFor(request.providerType, request.executionHarness),
      ) !== undefined);
  return creditsPay && !appWouldPayCredits
    ? OWN_RESUME_WOULD_SPEND_CREDITS
    : ownLogin();
}
