import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import {
  CODEX_CONTEXT_WINDOW_FLOOR,
  CODEX_LONG_CONTEXT_THRESHOLD,
  codexAutoCompactTokens,
  codexContextWindowPresets,
  resolveCodexContextWindowSupport,
  resolveCodexContextWindowTokens,
  type CodexContextWindowBounds,
  type CodexContextWindowSetting,
} from '@canopy/execution-engine/lib/codex-context-window';
import type { ChatContextUsageRequest } from '@canopy/desktop-shared/types';
import type { ReadCodexSpeedRouteRequest } from '@canopy/execution-engine/types/codex-speed-capabilities';
import type {
  CodexContextWindowControlState,
  UsageIndicatorContextBreakdown,
} from '@canopy/ui-shared/components';
import { useCodexSpeedRoute } from '@/hooks/useCodexSpeedRoute';
import {
  retainCodexSpeedSubscription,
  useCodexSpeedStore,
} from '@/stores/codexSpeedStore';
import { useChatStore } from '@/stores/chatStore';

const CODEX_DEFAULT_USABLE_PERCENT = 95;

export interface CodexContextWindowControl {
  state: CodexContextWindowControlState;
  onSelect: (tokens: number, source: 'preset' | 'custom') => void;
}

function appliedWindow(
  reportedTokens: number,
  bounds: Pick<CodexContextWindowBounds, 'usablePercent'>,
): number | undefined {
  return reportedTokens > 0
    ? Math.round((reportedTokens * 100) / bounds.usablePercent)
    : undefined;
}

function settingForTokens(
  tokens: number,
  source: 'preset' | 'custom',
  bounds: CodexContextWindowBounds,
): CodexContextWindowSetting {
  if (tokens === bounds.defaultTokens) return 'model-default';
  if (source === 'preset' && tokens === bounds.maxTokens) return 'maximum';
  if (source === 'preset' && tokens === CODEX_LONG_CONTEXT_THRESHOLD) {
    return 'standard-pricing';
  }
  return tokens;
}

export function useCodexContextWindowControl({
  chat,
  routeRequest,
  revalidationKey,
  setting,
  usedTokens,
  reportedWindowTokens,
}: {
  chat: ChatContextUsageRequest | undefined;
  routeRequest?: ReadCodexSpeedRouteRequest | null;
  revalidationKey?: string;
  setting: CodexContextWindowSetting | undefined;
  usedTokens: number;
  reportedWindowTokens: number;
}): {
  control: CodexContextWindowControl | undefined;
  breakdown: UsageIndicatorContextBreakdown | undefined;
} {
  const enabled = chat !== undefined;
  const defaultSetting = useChatStore(
    (state) =>
      state.modelDefaults?.modelConfigDefaultsByProvider?.codex?.contextWindow,
  );
  const effectiveSetting = setting ?? defaultSetting;
  const request: ReadCodexSpeedRouteRequest | null = chat
    ? (routeRequest ?? { context: { kind: 'chat', ...chat } })
    : null;
  const { route: liveRoute, status: routeStatus } = useCodexSpeedRoute({
    request,
    enabled,
    revalidationKey,
  });
  const requestKey = JSON.stringify(request);
  const [held, setHeld] = useState<{
    requestKey: string;
    route: CodexSpeedRouteFacts;
  } | null>(null);
  if (
    liveRoute &&
    (held?.route !== liveRoute || held.requestKey !== requestKey)
  ) {
    setHeld({ requestKey, route: liveRoute });
  }
  const route =
    liveRoute ?? (held?.requestKey === requestKey ? held.route : null);
  const catalog = useCodexSpeedStore((state) => state.catalog);
  const proxyRoute = route?.routeProfile === 'account-proxy';
  useEffect(() => {
    if (!enabled) return undefined;
    const release = retainCodexSpeedSubscription();
    void useCodexSpeedStore
      .getState()
      .read(proxyRoute ? { route: 'account-proxy' } : undefined);
    return release;
  }, [enabled, proxyRoute]);

  const support = useMemo(
    () => (route ? resolveCodexContextWindowSupport(catalog, route) : null),
    [catalog, route],
  );

  const onSelect = useCallback(
    (tokens: number, source: 'preset' | 'custom'): void => {
      if (!chat || support?.kind !== 'adjustable') return;
      void useChatStore
        .getState()
        .setContextWindow(
          settingForTokens(tokens, source, support.bounds),
          chat,
        );
    },
    [chat, support],
  );

  const breakdown = useMemo((): UsageIndicatorContextBreakdown | undefined => {
    if (!chat || reportedWindowTokens <= 0) return undefined;
    const bounds =
      support && support.kind !== 'unavailable'
        ? support.bounds
        : { usablePercent: CODEX_DEFAULT_USABLE_PERCENT };
    const configured = appliedWindow(reportedWindowTokens, bounds);
    if (configured === undefined) return undefined;
    const buffer = Math.max(
      0,
      reportedWindowTokens -
        codexAutoCompactTokens(
          configured,
          support && support.kind !== 'unavailable' ? support.bounds : {},
        ),
    );
    const used = Math.min(usedTokens, reportedWindowTokens);
    return {
      maxTokens: reportedWindowTokens,
      categories: [
        { name: 'Used', tokens: used, kind: 'used' },
        { name: 'Autocompact buffer', tokens: buffer, kind: 'buffer' },
        {
          name: 'Free space',
          tokens: Math.max(0, reportedWindowTokens - used - buffer),
          kind: 'free',
        },
      ],
    };
  }, [chat, reportedWindowTokens, support, usedTokens]);

  if (!chat) return { control: undefined, breakdown };
  if (!route || !support) {
    return {
      control:
        routeStatus === 'loading'
          ? undefined
          : {
              state: {
                kind: 'unavailable',
                reason: "Couldn't check this chat's context window options.",
              },
              onSelect,
            },
      breakdown,
    };
  }
  if (support.kind === 'unavailable') {
    const reason =
      support.reason === 'route'
        ? route.routeProfile === 'ai-credits'
          ? "AI Credits chats use the model's default context window."
          : "This chat's route uses the model's default context window."
        : support.reason === 'model'
          ? "This model's context window can't be changed."
          : route.routeProfile === 'account-proxy'
            ? "The account proxy doesn't list a larger context window for this model."
            : "Couldn't read this model's context window limits.";
    return {
      control:
        support.reason === 'catalog' && catalog?.status !== 'ready'
          ? undefined
          : { state: { kind: 'unavailable', reason }, onSelect },
      breakdown,
    };
  }
  if (support.kind === 'fixed') {
    return {
      control: {
        state: { kind: 'fixed', tokens: support.bounds.defaultTokens },
        onSelect,
      },
      breakdown,
    };
  }
  const presets = codexContextWindowPresets(support.bounds);
  const selectedTokens = resolveCodexContextWindowTokens(
    effectiveSetting,
    support.bounds,
  );
  const applied = appliedWindow(reportedWindowTokens, support.bounds);
  return {
    control: {
      state: {
        kind: 'adjustable',
        presets,
        selectedTokens,
        custom: !presets.includes(selectedTokens),
        defaultTokens: support.bounds.defaultTokens,
        maxTokens: support.bounds.maxTokens,
        floorTokens: Math.min(
          CODEX_CONTEXT_WINDOW_FLOOR,
          support.bounds.defaultTokens,
        ),
        thresholdTokens: CODEX_LONG_CONTEXT_THRESHOLD,
        usablePercent: support.bounds.usablePercent,
        billing: proxyRoute ? 'plan' : 'unknown',
        ...(applied !== undefined ? { appliedTokens: applied } : {}),
        usedTokens,
      },
      onSelect,
    },
    breakdown,
  };
}
