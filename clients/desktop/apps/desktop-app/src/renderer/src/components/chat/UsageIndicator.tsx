import { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
import { isCostWorkScope } from '@canopy/desktop-shared/lib/cost-scope';
import { useCopilotUsageRepair } from '@/hooks/useCopilotUsageRepair';
import { CopilotAccountUsage } from './CopilotAccountUsage';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
} from 'react';
import {
  CodexContextWindowControl,
  UsageIndicator as SharedUsageIndicator,
  createOpenCodeUsageResponse,
  type UsageIndicatorContextBreakdown,
} from '@canopy/ui-shared/components';
import {
  CODEX_LONG_CONTEXT_THRESHOLD,
  type CodexContextWindowSetting,
} from '@canopy/execution-engine/lib/codex-context-window';
import type { ReadCodexSpeedRouteRequest } from '@canopy/execution-engine/types/codex-speed-capabilities';
import { useCodexContextWindowControl } from './useCodexContextWindowControl';
import { useCostChatSummaryStore } from '@canopy/ui-app/cost';
import { UsageCostPreviewRow } from '@canopy/ui-shared/components/cost';
import type { CostScopeRef } from '@canopy/protocol/cost-view';
import {
  getModelDisplayName,
  getProviderForModel,
  type AgentProviderType,
  type ChatContextUsageRequest,
  type ChatTabUsage,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import { accountProxyHarnessForChat } from '@canopy/desktop-shared/lib/account-proxy';
import { useNavigationStore } from '@/stores/navigationStore';
import { useChatAccountSource } from '@/stores/accountProxyStore';
import { desktopCostClient } from '@/lib/cost/ipc-cost-client';
import { openSessionBreakdownPanel } from '@/lib/cost/open-cost-panels';
import { CursorAccountUsage } from './CursorAccountUsage';
import { PlanAccountUsage, type PlanAccountProvider } from './PlanAccountUsage';
import { ProxyAccountUsage } from './ProxyAccountUsage';
import { useWeeklyLimitUsedPercent } from './useWeeklyLimitUsedPercent';
import { createSeededTabUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import {
  useComposerAiCreditsBalance,
  type ComposerAiCreditsTarget,
} from '@/hooks/useComposerAiCreditsBalance';
import { useWorkModelLibraryAccess } from '@/hooks/useModelLibraryAccess';
import { chatAiCreditsScope } from '@/lib/aiCreditsScope';
import { requestChatInterestRedeclare } from '@/lib/chat-interest/redeclare';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';

interface UsageIndicatorProps {
  usage: ChatTabUsage | undefined;
  isCodex: boolean;
  isCursor?: boolean;
  executionHarness?: ModelHarness;
  model?: string;
  providerType?: AgentProviderType;
  aiCreditsRouted?: boolean;
  subscriptionBillingOverride?: boolean;
  accountProxyRouted?: boolean;
  contextTarget?: ChatContextUsageRequest;
  codexRouteRequest?: ReadCodexSpeedRouteRequest | null;
  alignRef?: RefObject<HTMLElement | null>;
  creditTarget?: ComposerAiCreditsTarget;
  aiCreditsBilled?: boolean;
  turnActive?: boolean;
  contextWindowSetting?: CodexContextWindowSetting;
  hideCost?: boolean;
}

const NO_CREDIT_TARGET: ComposerAiCreditsTarget = {};

export function UsageIndicator({
  usage,
  isCodex,
  isCursor,
  executionHarness,
  model,
  providerType,
  aiCreditsRouted = false,
  subscriptionBillingOverride,
  accountProxyRouted,
  contextTarget,
  codexRouteRequest,
  alignRef,
  creditTarget,
  aiCreditsBilled = false,
  turnActive = false,
  contextWindowSetting,
  hideCost = false,
}: UsageIndicatorProps): JSX.Element {
  useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const navigate = useNavigationStore((state) => state.navigate);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const creditBalance = useComposerAiCreditsBalance({
    target: creditTarget ?? NO_CREDIT_TARGET,
    aiCreditsRouted: aiCreditsRouted && creditTarget !== undefined,
    aiCreditsBilled: aiCreditsBilled && creditTarget !== undefined,
    turnActive,
  });
  const creditTargetProjectId = creditTarget?.projectId;
  const creditTargetWorktreeId = creditTarget?.worktreeId;
  const creditTargetChatId = creditTarget?.chatId;
  const accountRouteUnknown = accountProxyRouted === undefined;
  useEffect(() => {
    if (accountRouteUnknown && creditTargetChatId !== undefined)
      requestChatInterestRedeclare();
  }, [accountRouteUnknown, creditTargetChatId]);
  const creditScope = useMemo(
    () =>
      chatAiCreditsScope(
        creditTargetProjectId,
        creditTargetWorktreeId,
        creditTargetChatId,
      ),
    [creditTargetProjectId, creditTargetWorktreeId, creditTargetChatId],
  );
  const creditLibraryAccess = useWorkModelLibraryAccess(
    creditScope,
    creditBalance.credits !== null || creditBalance.pending,
  );
  const onManageCredits = useCallback(
    (): void => navigate('usage'),
    [navigate],
  );
  const usageModel = usage?.model || model;
  const modelLabel = usageModel ? getModelDisplayName(usageModel) : undefined;
  const isCopilot = isCopilotModel(usageModel ?? '');
  const selectedModel = model ?? usageModel;
  const opencode =
    (executionHarness ??
      providerType ??
      (selectedModel ? getProviderForModel(selectedModel) : undefined)) ===
    'opencode';
  const cursor = !isCopilot && (isCursor ?? isCursorModel(usageModel ?? ''));
  const { breakdown: claudeBreakdown, onOpenChange: onContextOpenChange } =
    useContextBreakdown(
      isCodex || cursor || isCopilot || opencode ? undefined : contextTarget,
    );
  const codexChat = isCodex && !cursor && !isCopilot && !opencode;
  const codexContextWindow = useCodexContextWindowControl({
    chat: codexChat ? contextTarget : undefined,
    routeRequest: codexRouteRequest,
    revalidationKey: executionHarness,
    setting: contextWindowSetting,
    usedTokens: usage?.contextTokens ?? 0,
    reportedWindowTokens: usage?.contextWindow ?? 0,
  });
  const contextBreakdown = claudeBreakdown ?? codexContextWindow.breakdown;
  const costTarget =
    contextTarget !== undefined &&
    isCostWorkScope(contextTarget.projectId, contextTarget.worktreeId)
      ? contextTarget
      : undefined;
  const costHidden = hideCost;
  const costScope: CostScopeRef = {
    kind: 'entry',
    projectId: costTarget?.projectId ?? '',
    worktreeId: costTarget?.worktreeId ?? '',
  };
  const costSummaryStore = useCostChatSummaryStore(
    desktopCostClient,
    costScope,
    costTarget?.chatId ?? '',
    {
      enabled: costTarget !== undefined && popoverOpen && !costHidden,
    },
  );
  const costPreview = costSummaryStore((state) =>
    state.problem === null ? state.value?.totals : undefined,
  );
  const proxyAccounts = costSummaryStore((state) =>
    state.problem === null ? state.value?.proxyAccounts : undefined,
  );
  const onOpenChange = useCallback(
    (open: boolean): void => {
      setPopoverOpen(open);
      onContextOpenChange(open);
    },
    [onContextOpenChange],
  );
  const onSeeDetails = useCallback((): void => {
    const openUsagePage = (): void => navigate('usage');
    if (costTarget === undefined) {
      openUsagePage();
      return;
    }
    void openSessionBreakdownPanel(
      { projectId: costTarget.projectId, worktreeId: costTarget.worktreeId },
      costTarget.chatId,
    ).then((result) => {
      if (result.status !== 'placed' && result.status !== 'revealed') {
        openUsagePage();
      }
    }, openUsagePage);
  }, [costTarget, navigate]);
  const planProvider = resolvePlanAccountProvider(
    usageModel,
    cursor || opencode,
    aiCreditsRouted,
  );
  const chatProviderType =
    providerType ?? (usageModel ? getProviderForModel(usageModel) : undefined);
  const proxyHarness = accountProxyHarnessForChat({
    providerType: chatProviderType,
    model: usageModel,
  });
  const accountSource = useChatAccountSource({
    providerType: chatProviderType,
    model: usageModel,
    sessionAccountProxyRouted: accountProxyRouted,
    chatChoseAiCredits: aiCreditsRouted,
    subscriptionBillingOverride,
  });
  const deviceAccountSource = useChatAccountSource({
    providerType: chatProviderType,
    model: usageModel,
    sessionAccountProxyRouted: undefined,
    chatChoseAiCredits: aiCreditsRouted,
    subscriptionBillingOverride,
  });
  const nativeSessionOffersProxy =
    proxyHarness === 'claude' &&
    accountSource === 'native' &&
    deviceAccountSource === 'account-proxy';
  const weeklyUsedPercent = useWeeklyLimitUsedPercent(
    accountSource === 'account-proxy' || aiCreditsBilled
      ? undefined
      : planProvider,
    usageModel,
    turnActive,
  );
  const copilotRepair = useCopilotUsageRepair(isCopilot);
  const displayUsage = isCopilot
    ? {
        ...usage,
        contextTokens: 0,
        contextWindow: 0,
        totalCostUsd: undefined,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
        numTurns: usage?.numTurns ?? 0,
        model: usageModel ?? '',
      }
    : usage;

  return (
    <>
      <SharedUsageIndicator
        usage={displayUsage}
        accountUsage={
          isCopilot ? (
            <CopilotAccountUsage repair={copilotRepair} />
          ) : proxyHarness &&
            (accountSource === 'account-proxy' || nativeSessionOffersProxy) ? (
            <ProxyAccountUsage
              accounts={proxyAccounts ?? []}
              harness={proxyHarness}
              {...(contextTarget ? { chat: contextTarget } : {})}
              {...(usageModel ? { model: usageModel } : {})}
              sessionOnProxy={accountSource === 'account-proxy'}
              {...(planProvider
                ? {
                    nativeFallback: (
                      <PlanAccountUsage provider={planProvider} />
                    ),
                  }
                : {})}
              turnActive={turnActive}
            />
          ) : cursor ? (
            <CursorAccountUsage />
          ) : planProvider ? (
            <PlanAccountUsage provider={planProvider} />
          ) : undefined
        }
        hideCost={costHidden}
        {...(!opencode && !costHidden ? { onSeeDetails } : {})}
        {...(contextBreakdown ? { contextBreakdown } : {})}
        {...(codexContextWindow.control
          ? {
              contextWindowControl: (
                <CodexContextWindowControl
                  state={codexContextWindow.control.state}
                  onSelect={codexContextWindow.control.onSelect}
                />
              ),
            }
          : {})}
        {...(codexChat
          ? { longContextThresholdTokens: CODEX_LONG_CONTEXT_THRESHOLD }
          : {})}
        {...(contextTarget !== undefined &&
        costPreview !== undefined &&
        !costHidden
          ? { costPreview: <UsageCostPreviewRow preview={costPreview} /> }
          : {})}
        onOpenChange={onOpenChange}
        {...(creditBalance.credits !== null || creditBalance.pending
          ? {
              creditBalance: {
                credits: creditBalance.credits,
                onManage: onManageCredits,
                ...(creditLibraryAccess !== undefined
                  ? { libraryAccess: creditLibraryAccess }
                  : {}),
              },
            }
          : {})}
        capsule
        {...(weeklyUsedPercent !== undefined
          ? { weeklyLimit: { usedPercent: weeklyUsedPercent } }
          : {})}
        {...(alignRef ? { alignRef } : {})}
        responseUsage={
          opencode
            ? createOpenCodeUsageResponse(usage?.opencodeReportedUsage)
            : cursor
              ? {
                  message: usage?.cursorReportedUsage
                    ? 'Latest reported response. Input includes cached tokens.'
                    : 'Cursor has not reported token usage.',
                  note: 'Response cost and context limit are unavailable.',
                  usage: usage?.cursorReportedUsage,
                }
              : undefined
        }
        isCodex={isCodex}
        modelLabel={modelLabel === usageModel ? '' : (modelLabel ?? '')}
        seedUsage={createSeededTabUsage(
          model,
          aiCreditsRouted,
          executionHarness,
        )}
      />
      {isCopilot ? copilotRepair.dialog : null}
    </>
  );
}

function resolvePlanAccountProvider(
  model: string | undefined,
  cursor: boolean,
  aiCreditsRouted: boolean,
): PlanAccountProvider | undefined {
  if (cursor || aiCreditsRouted || !model) return undefined;
  const provider = getProviderForModel(model);
  return provider === 'claude' || provider === 'codex' ? provider : undefined;
}

function useContextBreakdown(target: ChatContextUsageRequest | undefined): {
  breakdown: UsageIndicatorContextBreakdown | null;
  onOpenChange: (open: boolean) => void;
} {
  const [breakdown, setBreakdown] =
    useState<UsageIndicatorContextBreakdown | null>(null);
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  useEffect(() => {
    setBreakdown(null);
  }, [projectId, worktreeId, chatId]);
  const onOpenChange = useCallback(
    (open: boolean): void => {
      if (!open || !projectId || !worktreeId || !chatId) return;
      void window.api.chat
        .getContextUsage({ projectId, worktreeId, chatId })
        .then((next) => {
          setBreakdown(
            next
              ? { categories: next.categories, maxTokens: next.maxTokens }
              : null,
          );
        })
        .catch(() => setBreakdown(null));
    },
    [projectId, worktreeId, chatId],
  );
  return { breakdown, onOpenChange };
}
