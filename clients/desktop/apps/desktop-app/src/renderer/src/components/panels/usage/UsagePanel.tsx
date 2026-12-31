/* eslint-disable react-refresh/only-export-components -- also exports the pure `resolveUsagePanelSizeMode` resolver for direct unit testing */
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import { memo, useEffect, useRef, useState, type JSX } from 'react';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useWorktreeChatRenderState } from '@/stores/chatStore';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { resolveTabProviderType } from '@/stores/chat/tab-utils';
import { EmptyState } from '@canopy/ui-shared/components';
import { UsageUpdatedLine } from '@canopy/ui-shared';
import {
  ProviderUsageCard,
  AntigravityUsageSection,
  OpenCodeUsageSection,
} from '@/components/pages/usage/ProviderUsageCards';
import {
  selectAccountProviderUsageSummaries,
  type AccountProviderUsageSummary,
  type UsageAccountProvider,
} from '@/components/pages/usage/account-provider-usage';
import { AiCreditsUsageCard } from '@/components/pages/usage/AiCreditsUsageCard';
import { InterruptedSessionsNotice } from '@/components/pages/usage/InterruptedSessionsNotice';
import { useUsageRefresh } from '@/components/pages/usage/useUsageRefresh';
import { type UsagePanelVariant } from '@/lib/panels/usage-variants';

interface ContainerSize {
  readonly width: number;
  readonly height: number;
}

export type UsagePanelSizeMode =
  | 'full'
  | 'wide-short'
  | 'narrow-tall'
  | 'compact';

const WIDE_MIN_PX = 560;
const TALL_MIN_PX = 460;

export function resolveUsagePanelSizeMode(
  size: ContainerSize,
): UsagePanelSizeMode {
  if (size.width === 0 && size.height === 0) {
    return 'full';
  }
  const wide = size.width >= WIDE_MIN_PX;
  const tall = size.height >= TALL_MIN_PX;
  if (wide && tall) return 'full';
  if (wide && !tall) return 'wide-short';
  if (!wide && tall) return 'narrow-tall';
  return 'compact';
}

function useContainerSize(
  ref: React.RefObject<HTMLElement | null>,
): ContainerSize {
  const [size, setSize] = useState<ContainerSize>({ width: 0, height: 0 });

  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    const measure = (): void => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSize((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [ref]);

  return size;
}

export interface UsagePanelProps {
  readonly variant: UsagePanelVariant;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly visible: boolean;
}

function isUsageAccountProvider(
  provider: AgentProviderType | undefined,
): provider is UsageAccountProvider {
  return (
    provider === 'claude' ||
    provider === 'codex' ||
    provider === 'cursor' ||
    provider === 'copilot' ||
    provider === 'opencode'
  );
}

function resolveActiveProvider(
  variant: UsagePanelVariant,
  activeChatProvider: AgentProviderType | undefined,
): UsageAccountProvider | null {
  return variant === 'active-chat' && isUsageAccountProvider(activeChatProvider)
    ? activeChatProvider
    : null;
}

function resolveTargetProvider(
  variant: UsagePanelVariant,
  resolvedActiveProvider: UsageAccountProvider | null,
): UsageAccountProvider | 'all' | null {
  switch (variant) {
    case 'all':
      return 'all';
    case 'claude':
      return 'claude';
    case 'codex':
      return 'codex';
    case 'cursor':
      return 'cursor';
    case 'copilot':
      return 'copilot';
    case 'active-chat':
      return resolvedActiveProvider;
  }
}

function filterVariantCards(
  targetProvider: UsageAccountProvider | 'all' | null,
  accountProviders: AccountProviderUsageSummary[],
): AccountProviderUsageSummary[] {
  if (targetProvider === null) {
    return [];
  }
  if (targetProvider === 'all') {
    return accountProviders;
  }
  return accountProviders.filter(
    (provider) => provider.provider === targetProvider,
  );
}

export const UsagePanel = memo(function UsagePanel({
  variant,
  projectId,
  worktreeId,
  visible,
}: UsagePanelProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const sizeMode = resolveUsagePanelSizeMode(useContainerSize(rootRef));

  const initialize = useObservabilityStore((s) => s.initialize);
  const usage = useObservabilityStore((s) => s.usage);
  const refreshProviderUsage = useObservabilityStore(
    (s) => s.refreshProviderUsage,
  );
  const refreshProviderUsageDetails = useObservabilityStore(
    (s) => s.refreshProviderUsageDetails,
  );
  const refreshingProviders = useObservabilityStore(
    (s) => s.refreshingProviders,
  );

  const runsOnLocalAccounts =
    useScopeCapabilities({ projectId }).subscriptionProviders === true;
  const pairedActiveChat =
    variant === 'active-chat' && isPairedComputerTask(projectId);
  const cloudActiveChat =
    variant === 'active-chat' && !runsOnLocalAccounts && !pairedActiveChat;

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const { updatedAt, refreshing, refresh } = useUsageRefresh({
    includeAiCredits: variant === 'all' || cloudActiveChat,
  });

  useEffect(() => {
    void initialize();
  }, [initialize]);

  useEffect(() => {
    if (!visible) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return (): void => clearInterval(interval);
  }, [visible]);

  const activeChatProvider = useWorktreeChatRenderState(
    `${projectId}/${worktreeId}`,
    (worktreeChat): AgentProviderType | undefined => {
      if (!worktreeChat) {
        return undefined;
      }
      return (
        resolveTabProviderType(
          worktreeChat.tabs.find((tab) => tab.id === worktreeChat.activeTabId),
        ) ?? worktreeChat.lastActiveChatProvider
      );
    },
  );

  const activeProvider =
    cloudActiveChat || pairedActiveChat
      ? null
      : resolveActiveProvider(variant, activeChatProvider);
  const showOpenCode =
    usage.openCodeAccounts !== undefined &&
    (variant === 'all' || activeProvider === 'opencode');
  const showAntigravity =
    usage.antigravityAccount !== undefined && variant === 'all';
  const targetProvider = resolveTargetProvider(variant, activeProvider);
  const cards = filterVariantCards(
    targetProvider,
    selectAccountProviderUsageSummaries(usage),
  );

  const padX = sizeMode === 'full' ? 'px-6' : 'px-3';
  const noActiveChat = variant === 'active-chat' && activeProvider === null;
  const showAiCredits = variant === 'all' || cloudActiveChat;

  return (
    <div
      ref={rootRef}
      data-testid="usage-panel"
      data-variant={variant}
      data-size-mode={sizeMode}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
    >
      <div
        data-testid="usage-panel-cards"
        className={`flex min-h-0 flex-1 flex-col gap-6 overflow-auto py-3 ${padX}`}
      >
        {!pairedActiveChat && (
          <UsageUpdatedLine
            updatedAt={updatedAt}
            nowMs={nowMs}
            refreshing={refreshing}
            onRefresh={refresh}
          />
        )}
        <InterruptedSessionsNotice />
        {pairedActiveChat ? (
          <p
            data-testid="usage-panel-paired-chat"
            className="text-s fg-secondary text-pretty"
          >
            {
              "This chat runs on the other computer. Its usage isn't available here."
            }
          </p>
        ) : cloudActiveChat ? (
          <p
            data-testid="usage-panel-cloud-chat"
            className="text-s fg-secondary"
          >
            {
              "This chat runs in the cloud on AI Credits. Accounts on this computer don't apply to it."
            }
          </p>
        ) : cards.length === 0 && !showOpenCode && !showAntigravity ? (
          <EmptyState
            tone="quiet"
            titleWeight="normal"
            title={
              noActiveChat
                ? 'This panel follows the active chat. Open or focus a chat with account usage to see it here.'
                : 'No provider usage is available yet.'
            }
          />
        ) : (
          cards.map((provider) => (
            <ProviderUsageCard
              key={provider.provider}
              provider={provider}
              nowMs={nowMs}
              snapshots={usage.accountSnapshots ?? []}
              refreshingProviders={refreshingProviders}
              refreshProviderUsage={refreshProviderUsage}
              refreshProviderUsageDetails={refreshProviderUsageDetails}
            />
          ))
        )}
        {showOpenCode && <OpenCodeUsageSection usage={usage} />}
        {showAntigravity && <AntigravityUsageSection usage={usage} />}
        {showAiCredits && <AiCreditsUsageCard />}
      </div>
    </div>
  );
});
