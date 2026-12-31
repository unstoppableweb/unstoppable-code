import { useMemo } from 'react';
import type { CodexSpeedRouteContext } from '@canopy/execution-engine/types/codex-speed-capabilities';
import { useCodexSpeedRoute } from './useCodexSpeedRoute';
import {
  codexSpeedBlockedReason,
  codexSpeedDowngrade,
  codexUltraFastNote,
  useCodexSpeedControl,
  type CodexSpeedControl,
  type CodexSpeedRouteRequest,
} from './useCodexSpeedControl';

export interface ContextualCodexSpeedControl extends CodexSpeedControl {
  ultraFastNote: string | null;
}

export function useContextualCodexSpeedControl({
  enabled,
  context,
  route,
  revalidationKey,
}: {
  enabled: boolean;
  context: CodexSpeedRouteContext | null;
  route: Omit<CodexSpeedRouteRequest, 'routeProfile'>;
  revalidationKey?: string;
}): ContextualCodexSpeedControl {
  const host = useCodexSpeedRoute({
    enabled,
    request: context
      ? {
          context,
          model: route.model ?? null,
          modelSelection: route.auto ? 'auto' : 'explicit',
        }
      : null,
    revalidationKey,
  });
  const control = useCodexSpeedControl({
    enabled,
    route: { ...route, routeProfile: host.route?.routeProfile },
    chatRoute: context?.kind === 'chat' ? host.route : null,
  });
  const loading = enabled && host.status === 'loading';
  const status = loading ? 'loading' : control.status;
  const states = useMemo(
    () =>
      loading
        ? {
            ...control.states,
            ultrafast: {
              selectable: false,
              shortReason: 'Checking availability',
              reason: 'Checking whether Ultra fast can run for this model.',
            },
          }
        : control.states,
    [loading, control.states],
  );
  return useMemo(
    () => ({
      states,
      skipsSilently: control.skipsSilently,
      ultraFastNote: codexUltraFastNote(states, control.skipsSilently),
      persistentAvailable:
        enabled && !host.refreshing && !loading && control.persistentAvailable,
      status,
      refreshing: loading || control.refreshing || host.refreshing,
      canRefresh: enabled,
      refresh: (): void => {
        control.refresh();
        void host.refresh();
      },
      blockedReason: (speed) => codexSpeedBlockedReason(speed, states, status),
      downgrade: (speed) =>
        host.route?.billingUnsaved
          ? null
          : codexSpeedDowngrade(speed, states, status),
    }),
    [states, status, control, host, enabled, loading],
  );
}
