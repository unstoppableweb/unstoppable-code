import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import { MCP_INSTALL_HARNESSES } from '@canopy/protocol/mcp-servers';
import { useProviderAvailability } from './useProviderAvailability';
import { useCursorChatAvailable } from './useCursorChatAvailable';
import { invalidateClaudeAuthStatusCache } from './useClaudeAuthStatus';
import { invalidateCodexAuthStatusCache } from './useCodexAuthStatus';
import {
  useAccountProxyStatus,
  useAccountProxyStore,
} from '@/stores/accountProxyStore';

export interface SetUpHarnesses {
  readonly harnesses: readonly HarnessCompatibilityHarness[];
  readonly settled: boolean;
  readonly pending: readonly HarnessCompatibilityHarness[];
}

export function useSetUpHarnesses(enabled: boolean): SetUpHarnesses {
  const availability = useProviderAvailability();
  const cursor = useCursorChatAvailable(enabled);
  const proxy = useAccountProxyStatus();
  const proxyRefreshing = useAccountProxyStore((state) => state.refreshing);
  const proxySettled =
    window.api?.accountProxy === undefined ||
    (proxy !== null &&
      !proxyRefreshing &&
      !(proxy.connection && proxy.refreshedAt === null));
  return useMemo(() => {
    if (!enabled) return { harnesses: [], settled: true, pending: [] };
    const setUp: Record<HarnessCompatibilityHarness, boolean> = {
      claude:
        !availability.claude.loading &&
        (availability.claude.nativeAuth || availability.claude.creditsEligible),
      codex:
        !availability.codex.loading &&
        (availability.codex.nativeAuth || availability.codex.creditsEligible),
      cursor,
      copilot: availability.copilot.selectable,
      opencode: availability.opencode.selectable,
    };
    const answered = (harness: 'claude' | 'codex'): boolean => {
      const read = availability[harness];
      return (
        setUp[harness] ||
        (proxySettled &&
          !read.loading &&
          read.nativeAuthInconclusive !== true &&
          read.creditsInconclusive !== true)
      );
    };
    const pending = DISCOVERY_PENDING_HARNESSES.filter(
      (harness) => !answered(harness),
    );
    return {
      harnesses: MCP_INSTALL_HARNESSES.filter((harness) => setUp[harness]),
      settled: pending.length === 0,
      pending,
    };
  }, [availability, cursor, enabled, proxySettled]);
}

export const HARNESS_DISCOVERY_WAIT_MS = 15_000;

const DISCOVERY_PENDING_HARNESSES: readonly ('claude' | 'codex')[] = [
  'claude',
  'codex',
];

export function conclusivelyNotSetUp(
  harnesses: readonly HarnessCompatibilityHarness[],
  pending: readonly HarnessCompatibilityHarness[],
): HarnessCompatibilityHarness[] {
  return DISCOVERY_PENDING_HARNESSES.filter(
    (harness) => !harnesses.includes(harness) && !pending.includes(harness),
  );
}

const FOCUS_RECHECK_INTERVAL_MS = 10_000;

export function useHarnessesNotSetUp(
  enabled: boolean,
): readonly HarnessCompatibilityHarness[] {
  const setUp = useSetUpHarnesses(enabled);
  const previous = useRef<readonly HarnessCompatibilityHarness[]>([]);
  const notSetUp = useMemo(
    (): readonly HarnessCompatibilityHarness[] =>
      enabled
        ? DISCOVERY_PENDING_HARNESSES.filter(
            (harness) =>
              !setUp.harnesses.includes(harness) &&
              (!setUp.pending.includes(harness) ||
                previous.current.includes(harness)),
          )
        : [],
    [enabled, setUp],
  );
  previous.current = notSetUp;
  useEffect(() => {
    if (!enabled) return undefined;
    let lastCheckMs = -Infinity;
    const onFocus = (): void => {
      if (Date.now() - lastCheckMs < FOCUS_RECHECK_INTERVAL_MS) return;
      lastCheckMs = Date.now();
      if (previous.current.includes('claude'))
        invalidateClaudeAuthStatusCache();
      if (previous.current.includes('codex')) invalidateCodexAuthStatusCache();
    };
    window.addEventListener('focus', onFocus);
    return (): void => window.removeEventListener('focus', onFocus);
  }, [enabled]);
  return notSetUp;
}

export interface SettledSetUpHarnesses {
  readonly harnesses: HarnessCompatibilityHarness[];
  readonly pendingHarnesses: HarnessCompatibilityHarness[];
}

export function useSettledSetUpHarnesses(
  enabled: boolean,
): () => Promise<SettledSetUpHarnesses> {
  const setUpHarnesses = useSetUpHarnesses(enabled);
  const ref = useRef(setUpHarnesses);
  ref.current = setUpHarnesses;
  return useCallback(async (): Promise<SettledSetUpHarnesses> => {
    const deadline = Date.now() + HARNESS_DISCOVERY_WAIT_MS;
    while (!ref.current.settled && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    const { harnesses, settled } = ref.current;
    const pendingHarnesses: HarnessCompatibilityHarness[] = settled
      ? []
      : DISCOVERY_PENDING_HARNESSES.filter(
          (harness) => !harnesses.includes(harness),
        );
    return { harnesses: [...harnesses], pendingHarnesses };
  }, []);
}
