import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { SharedAutomationInstallSource } from '@canopy/protocol/automations';
import { toCuratedAutomationInstallSource } from '@canopy/protocol/automation-catalog';
import type { AutomationInstallSourceKind } from '@/lib/automationShareRelationship';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';

export type MarketplaceAutomationSourceKind = Exclude<
  AutomationInstallSourceKind,
  'public'
>;

export function automationUpdateSourceOf(
  activity: ScheduledActivity,
): { sourceKind: MarketplaceAutomationSourceKind; remoteId: string } | null {
  if (!activity.installedFrom) return null;
  const sourceKind = activity.installedFrom.sourceKind ?? 'shared';
  if (sourceKind === 'public') return null;
  return { sourceKind, remoteId: activity.installedFrom.remoteId };
}

export interface PendingAutomationUpdate {
  readonly activity: ScheduledActivity;
  readonly sourceKind: MarketplaceAutomationSourceKind;
  readonly detail: SharedAutomationInstallSource;
}

export interface AutomationUpdateSource {
  readonly openUpdate: (activity: ScheduledActivity) => Promise<void>;
  readonly pending: PendingAutomationUpdate | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly clear: () => void;
}

export function useAutomationUpdateSource(): AutomationUpdateSource {
  const [pending, setPending] = useState<PendingAutomationUpdate | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  useEffect(
    () => (): void => {
      requestRef.current += 1;
    },
    [],
  );

  const openUpdate = useCallback(
    async (activity: ScheduledActivity): Promise<void> => {
      const source = automationUpdateSourceOf(activity);
      if (source === null) return;
      const request = ++requestRef.current;
      setLoading(true);
      setError(null);
      try {
        const detail =
          source.sourceKind === 'curated'
            ? toCuratedAutomationInstallSource(
                await window.api.automations.getCurated(source.remoteId),
              )
            : await window.api.automations.getShared(source.remoteId);
        if (requestRef.current !== request) return;
        setPending({ activity, sourceKind: source.sourceKind, detail });
      } catch (cause: unknown) {
        if (requestRef.current !== request) return;
        const message = resolveSharedResourceErrorMessage(cause, {
          unsupportedResource: 'automations',
        });
        setError(message);
        throw new Error(message);
      } finally {
        if (requestRef.current === request) setLoading(false);
      }
    },
    [],
  );

  const clear = useCallback((): void => setPending(null), []);

  return { openUpdate, pending, loading, error, clear };
}
