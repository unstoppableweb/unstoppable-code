import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { isGatewayRequestTooLarge } from '@canopy/protocol';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { newComposerMessageId } from '@/stores/chat/ids';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import {
  computeUsageLimitResumePrompt,
  isCurrentFailureNotice,
} from '@canopy/agent-transcript';
import {
  MODEL_LIBRARY_UNLOCK_COPY,
  CanopyProxyErrorPresentation,
  CanopyProxySettingsAction,
  NoticeButton,
  useCanopyProxyErrorCopy,
} from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  CONTACT_ORG_ADMIN_COPY,
  useUnlockModelsAction,
  type UnlockModelsResult,
} from '@/lib/openBillingPage';
import type { AiCreditsScopeRequest } from '@canopy/desktop-shared/types';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import {
  aiCreditsScopeKey,
  readNavigationScopeKey,
  useChatTargetAiCreditsScope,
  useNavigationScopeKey,
} from '@/lib/aiCreditsScope';
import { useWorkModelLibraryAccess } from '@/hooks/useModelLibraryAccess';
import { useModelLibraryAccessStore } from '@/lib/modelLibraryAccess';
import { useModelUnlockIntentStore } from '@/lib/modelUnlockIntent';
import {
  useChatStore,
  useChatTabRenderState,
  type ChatMessage,
} from '@/stores/chatStore';
import { useChatHere } from './resolve-chat-target';
import {
  canStartChatFromSummary,
  readStartChatFromSummary,
  startChatFromSummary,
  subscribeStartChatFromSummary,
} from '@/stores/chat/oversized-chat-recovery';
import { chatBannerKey } from '@/stores/aiCreditsBannerStore';
import {
  useTransientRetryBannerStore,
  useTransientRetryState,
} from '@/stores/transientRetryBannerStore';
import type {
  CanopyProxyError,
  CanopyProxyErrorCode,
} from './chatConnectionErrors';
import {
  openAccountOrganizationPage,
  openCloudAccountSettings,
} from '@/lib/navigation/settings-destinations';

type NoticeAction =
  | 'settings'
  | 'retry'
  | 'copy-id'
  | 'unlock'
  | 'organizations'
  | 'new-chat';

function noticeAction(error: CanopyProxyError): NoticeAction {
  const code: CanopyProxyErrorCode = error.code;
  switch (code) {
    case 'credentials_unavailable':
      return 'settings';
    case 'upstream_unavailable':
      return 'retry';
    case 'invalid_request':
      return isGatewayRequestTooLarge(error) ? 'new-chat' : 'copy-id';
    case 'no_billing_source':
      return 'copy-id';
    case 'session_budget_exhausted':
      return 'copy-id';
    case 'guest_model_not_allowed':
      return 'settings';
    case 'model_locked':
      return 'unlock';
    case 'proxy_internal_error':
      return 'copy-id';
    case 'local_connection_interrupted':
      return 'copy-id';
    case 'work_owner_not_member':
      return 'organizations';
  }
}

function computeProxyRetryPrompt(
  messages: ChatMessage[],
): ReturnType<typeof computeUsageLimitResumePrompt> {
  return computeUsageLimitResumePrompt(messages);
}

function unlockIdentity(
  accountKey: string | null | undefined,
  scopeKey: string,
  ownerKey: string | undefined,
): string {
  return `${String(accountKey)}\u0000${scopeKey}\u0000${ownerKey ?? ''}`;
}

function readLiveUnlockState(scope: AiCreditsScopeRequest | undefined): {
  readonly identity: string;
  readonly scopeIdentity: string;
  readonly ownerKey: string | undefined;
  readonly access: ModelLibraryAccess | undefined;
} {
  const scopeKey = aiCreditsScopeKey(scope, readNavigationScopeKey());
  const { accountKey, workAccess } = useModelLibraryAccessStore.getState();
  const read = workAccess?.[scopeKey];
  const ownerKey = read?.accountKey === accountKey ? read?.ownerKey : undefined;
  return {
    identity: unlockIdentity(accountKey, scopeKey, ownerKey),
    scopeIdentity: unlockIdentity(accountKey, scopeKey, undefined),
    ownerKey,
    access:
      scope !== undefined && read?.accountKey === accountKey
        ? read?.access
        : undefined,
  };
}

type LocalUnlockResult = UnlockModelsResult | { readonly outcome: 'opening' };

export interface CanopyProxyErrorNoticeProps {
  error: CanopyProxyError;
  originChatTabId?: string;
  sourceText?: string;
}

export const CanopyProxyErrorNotice = memo(function CanopyProxyErrorNotice({
  error,
  originChatTabId,
  sourceText,
}: CanopyProxyErrorNoticeProps): JSX.Element | null {
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const { starting: startingChat, error: startChatError } =
    useSyncExternalStore(subscribeStartChatFromSummary, () =>
      readStartChatFromSummary(originChatTabId ?? ''),
    );
  const correlationId = error.correlationId;
  const { target: retryTarget, press } = useChatHere(originChatTabId);
  const canRetry = retryTarget !== null;
  const requestedAction = noticeAction(error);
  const action: NoticeAction =
    requestedAction === 'new-chat' &&
    (retryTarget === null || !canStartChatFromSummary(retryTarget))
      ? 'copy-id'
      : requestedAction;
  const automaticRetry = useTransientRetryState(retryTarget);

  const isStreaming = useChatTabRenderState(retryTarget, ({ tab }) => {
    if (!retryTarget) {
      return false;
    }
    return tab?.status === 'streaming';
  });

  const isLatestFailure = useChatTabRenderState(retryTarget, ({ tab }) => {
    if (!retryTarget) {
      return false;
    }
    const messages = tab?.messages ?? [];
    return isCurrentFailureNotice(messages, sourceText, correlationId);
  });

  const copiedResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => (): void => {
      if (copiedResetTimer.current !== null) {
        clearTimeout(copiedResetTimer.current);
      }
    },
    [],
  );

  const handleCopyId = useCallback((): void => {
    if (!correlationId) {
      return;
    }
    void (async (): Promise<void> => {
      const ok = await copyTextToClipboard(correlationId);
      if (ok) {
        setCopied(true);
        if (copiedResetTimer.current !== null) {
          clearTimeout(copiedResetTimer.current);
        }
        copiedResetTimer.current = setTimeout(() => {
          copiedResetTimer.current = null;
          setCopied(false);
        }, 2000);
      }
    })();
  }, [correlationId]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  const isUnlockBranch = action === 'unlock';
  const unlockScope = useChatTargetAiCreditsScope(retryTarget);
  const unlockModels = useUnlockModelsAction(unlockScope);
  const scopedAccess = useWorkModelLibraryAccess(
    unlockScope,
    isUnlockBranch && unlockScope !== undefined,
  );
  const unlockAccountKey = useModelLibraryAccessStore(
    (state) => state.accountKey,
  );
  const navigationScopeKey = useNavigationScopeKey();
  const unlockScopeKey = aiCreditsScopeKey(unlockScope, navigationScopeKey);
  const unlockOwnerKey = useModelLibraryAccessStore((state) => {
    const read = state.workAccess?.[unlockScopeKey];
    return read?.accountKey === state.accountKey ? read?.ownerKey : undefined;
  });
  const currentScopeIdentity = unlockIdentity(
    unlockAccountKey,
    unlockScopeKey,
    undefined,
  );
  const currentUnlockIdentity = unlockIdentity(
    unlockAccountKey,
    unlockScopeKey,
    unlockOwnerKey,
  );
  const [localUnlock, setLocalUnlock] = useState<{
    readonly identity: string;
    readonly result: LocalUnlockResult | null;
  }>({ identity: currentUnlockIdentity, result: null });
  if (localUnlock.identity !== currentUnlockIdentity) {
    const discoveringOwnerWhileOpening =
      localUnlock.identity === currentScopeIdentity &&
      unlockOwnerKey !== undefined &&
      localUnlock.result?.outcome === 'opening';
    setLocalUnlock({
      identity: currentUnlockIdentity,
      result: discoveringOwnerWhileOpening ? localUnlock.result : null,
    });
  }
  const unlockResult =
    localUnlock.identity === currentUnlockIdentity ? localUnlock.result : null;
  const unlockAttemptRef = useRef(0);
  const mountedScopeIdentity = useRef<string | null>(null);
  const mountedOwnerKey = useRef<string | undefined>(unlockOwnerKey);
  useLayoutEffect(() => {
    mountedScopeIdentity.current = currentScopeIdentity;
    mountedOwnerKey.current = readLiveUnlockState(unlockScope).ownerKey;
    return (): void => {
      mountedScopeIdentity.current = null;
      unlockAttemptRef.current += 1;
    };
  }, [currentScopeIdentity, unlockScope]);
  useLayoutEffect(() => {
    if (
      mountedOwnerKey.current !== undefined &&
      mountedOwnerKey.current !== unlockOwnerKey
    ) {
      unlockAttemptRef.current += 1;
    }
    mountedOwnerKey.current = unlockOwnerKey;
  }, [unlockOwnerKey]);
  const canConfirmLocally =
    typeof unlockAccountKey === 'string' &&
    unlockAccountKey.length > 0 &&
    unlockScope !== undefined;
  const unlockRequestId =
    unlockResult?.outcome === 'opened' ? unlockResult.requestId : undefined;
  const unlockConfirmed = useModelUnlockIntentStore(
    (state) =>
      unlockRequestId !== undefined &&
      canConfirmLocally &&
      state.intent?.requestId === unlockRequestId &&
      state.intent.accountId === unlockAccountKey &&
      (unlockOwnerKey === undefined || state.intent.owner === unlockOwnerKey) &&
      state.intent.chatId === (retryTarget?.chatId ?? null) &&
      state.intent.scope !== undefined &&
      aiCreditsScopeKey(state.intent.scope, navigationScopeKey) ===
        aiCreditsScopeKey(unlockScope, navigationScopeKey) &&
      (state.phase === 'unlocked' ||
        state.phase === 'applying' ||
        state.phase === 'apply-failed'),
  );
  const unlocked =
    isUnlockBranch &&
    (scopedAccess === 'unlocked' ||
      (scopedAccess === undefined &&
        canConfirmLocally &&
        (unlockConfirmed || unlockResult?.outcome === 'unlocked')));
  const handleUnlock = useCallback((): void => {
    const live = readLiveUnlockState(unlockScope);
    if (
      mountedScopeIdentity.current !== currentScopeIdentity ||
      live.scopeIdentity !== currentScopeIdentity ||
      (unlockOwnerKey !== undefined && live.ownerKey !== unlockOwnerKey) ||
      live.access === 'unlocked'
    ) {
      return;
    }
    unlockAttemptRef.current += 1;
    const attempt = unlockAttemptRef.current;
    setLocalUnlock({
      identity: live.identity,
      result: { outcome: 'opening' },
    });
    void (async (): Promise<void> => {
      let result: UnlockModelsResult;
      try {
        result = await unlockModels({
          source: 'desktop',
          ...(originChatTabId ? { chatId: originChatTabId } : {}),
        });
      } catch {
        result = { outcome: 'failed' };
      }
      const latest = readLiveUnlockState(unlockScope);
      if (
        !mountedRef.current ||
        mountedScopeIdentity.current !== currentScopeIdentity ||
        attempt !== unlockAttemptRef.current ||
        latest.scopeIdentity !== currentScopeIdentity ||
        (unlockOwnerKey !== undefined && latest.ownerKey !== unlockOwnerKey)
      ) {
        return;
      }
      setLocalUnlock({
        identity: latest.identity,
        result: result.outcome === 'sign-in' ? null : result,
      });
    })();
  }, [
    currentScopeIdentity,
    originChatTabId,
    unlockModels,
    unlockOwnerKey,
    unlockScope,
  ]);

  const handleOpenSettings = useCallback((): void => {
    openCloudAccountSettings();
  }, []);

  const handleRetry = useCallback((): void => {
    const resolved = press();
    if (!resolved) {
      return;
    }
    const liveTab = useChatStore
      .getState()
      .worktreeChats[
        `${resolved.target.projectId}/${resolved.target.worktreeId}`
      ]?.tabs.find((tab) => tab.id === resolved.target.chatId);
    const liveRetry =
      useTransientRetryBannerStore.getState().stateByChat[
        chatBannerKey(resolved.target)
      ];
    if (
      liveTab?.status === 'streaming' ||
      (liveRetry && !liveRetry.exhausted)
    ) {
      return;
    }
    if (
      !isCurrentFailureNotice(
        liveTab?.messages ?? [],
        sourceText,
        correlationId,
      )
    ) {
      return;
    }
    setRetrying(true);
    const pairedFence = mintFenceTokenFor(resolved.target.projectId);
    void (async (): Promise<void> => {
      try {
        const prompt = computeProxyRetryPrompt(resolved.messages);
        await useChatStore
          .getState()
          .sendMessage(
            prompt.text,
            prompt.fileReferences,
            resolved.target,
            prompt.inputMode ?? 'typed',
            {
              userMessageId: newComposerMessageId(
                `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
              ),
              ...(pairedFence ? { pairedFence } : {}),
              ...(prompt.attachmentPaths?.length
                ? { attachmentPaths: prompt.attachmentPaths }
                : {}),
              ...(prompt.attachmentPromptContexts?.length
                ? { attachmentPromptContexts: prompt.attachmentPromptContexts }
                : {}),
            },
          );
      } catch {
      } finally {
        setRetrying(false);
      }
    })();
  }, [press, sourceText, correlationId]);

  const handleStartChat = useCallback((): void => {
    const resolved = press();
    if (
      !resolved ||
      !isCurrentFailureNotice(resolved.messages, sourceText, correlationId)
    )
      return;
    startChatFromSummary(useChatStore.getState, resolved.target).catch(
      (cause: unknown) => {
        reportClientAppError(cause, {
          source: 'chat.oversized_chat_new_chat',
        });
      },
    );
  }, [press, sourceText, correlationId]);

  const unlockOutcome =
    action === 'unlock' && !unlocked ? unlockResult?.outcome : undefined;
  const unlockStatus =
    unlockOutcome === 'opened' ? (
      <div data-testid="chat-canopy-proxy-error-unlock-waiting">
        {MODEL_LIBRARY_UNLOCK_COPY.waitingInBrowser}
      </div>
    ) : unlockOutcome === 'contact-admin' ? (
      <div data-testid="chat-canopy-proxy-error-unlock-contact-admin">
        {CONTACT_ORG_ADMIN_COPY}
      </div>
    ) : unlockOutcome === 'failed' ? (
      <div data-testid="chat-canopy-proxy-error-unlock-failed">
        {"Couldn't open your browser."}
      </div>
    ) : null;

  const startChatStatus =
    action === 'new-chat' && startChatError !== null ? (
      <div data-testid="chat-canopy-proxy-error-new-chat-failed">
        {startChatError}
      </div>
    ) : null;

  const detail = unlockStatus ?? startChatStatus ?? undefined;

  const copyIdVariant = action === 'copy-id' ? 'primary' : 'secondary';

  const offersCopyId = Boolean(correlationId) && !unlocked;

  const hasActions =
    offersCopyId ||
    action === 'settings' ||
    action === 'organizations' ||
    (action === 'unlock' && !unlocked) ||
    action === 'retry' ||
    action === 'new-chat';

  const actions = hasActions ? (
    <>
      {offersCopyId ? (
        <NoticeButton
          variant={copyIdVariant}
          data-testid="chat-canopy-proxy-error-copy-id"
          onClick={handleCopyId}
        >
          {copied ? 'Copied' : 'Copy details'}
        </NoticeButton>
      ) : null}
      {action === 'settings' ? (
        <CanopyProxySettingsAction onClick={handleOpenSettings} />
      ) : null}
      {action === 'organizations' ? (
        <NoticeButton
          variant="primary"
          data-testid="chat-canopy-proxy-error-view-organizations"
          onClick={(): void => {
            openAccountOrganizationPage({ scope: 'organizations' });
          }}
        >
          View organizations
        </NoticeButton>
      ) : null}
      {action === 'unlock' && !unlocked ? (
        <NoticeButton
          variant="primary"
          data-testid="chat-canopy-proxy-error-unlock"
          onClick={handleUnlock}
          disabled={unlockResult?.outcome === 'opening'}
        >
          {error.recovery === 'sign_in'
            ? MODEL_LIBRARY_UNLOCK_COPY.signInAction
            : MODEL_LIBRARY_UNLOCK_COPY.purchaseAction}
        </NoticeButton>
      ) : null}
      {action === 'new-chat' ? (
        <NoticeButton
          variant="primary"
          data-testid="chat-canopy-proxy-error-new-chat"
          onClick={handleStartChat}
          disabled={startingChat || isStreaming || !isLatestFailure}
          {...(!isLatestFailure
            ? { title: 'This chat has moved on since this failed.' }
            : {})}
        >
          {startingChat ? 'Starting…' : 'Start new chat'}
        </NoticeButton>
      ) : null}
      {action === 'retry' ? (
        <NoticeButton
          variant="primary"
          data-testid="chat-canopy-proxy-error-retry"
          onClick={handleRetry}
          disabled={retrying || !canRetry || isStreaming || !isLatestFailure}
          {...(!canRetry
            ? { title: 'This chat is no longer open.' }
            : isStreaming
              ? {
                  title: 'This chat is already running. Wait for it to finish.',
                }
              : !isLatestFailure
                ? {
                    title: 'This chat has moved on since this failed.',
                  }
                : {})}
        >
          Try again
        </NoticeButton>
      ) : null}
    </>
  ) : undefined;

  const hidden =
    error.code === 'upstream_unavailable' &&
    isLatestFailure &&
    automaticRetry !== null &&
    !automaticRetry.exhausted;
  const copy = useCanopyProxyErrorCopy(error, !hidden);
  if (hidden) return null;

  return (
    <CanopyProxyErrorPresentation
      state={unlocked ? 'resolved' : 'unresolved'}
      announcement="live"
      dataTestId="chat-canopy-proxy-error"
      title={copy.title}
      {...(detail !== undefined ? { detail } : {})}
      {...(actions !== undefined ? { actions } : {})}
    >
      {copy.description}
    </CanopyProxyErrorPresentation>
  );
});
