import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type { IssueTrackerSiteConnection } from '@canopy/protocol/canopy-core';
import {
  ISSUE_TRACKER_SITES_CHANGED_EVENT,
  subscribeToConnectionChange,
} from '@/lib/integrationConnectionEvents';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';

export interface IssueTrackerSites {
  readonly connections: readonly IssueTrackerSiteConnection[] | null;
  readonly failure: InlineFailure | null;
  readonly unreadable: boolean;
  readonly loading: boolean;
  readonly reload: () => void;
}

export function useIssueTrackerSites(
  providerId: string,
  label: string,
): IssueTrackerSites {
  const [connections, setConnections] = useState<
    readonly IssueTrackerSiteConnection[] | null
  >(null);
  const [failure, setFailure] = useState<InlineFailure | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const [loading, setLoading] = useState(true);
  const latestRead = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const read = ++latestRead.current;
    const copy = `Couldn't read your ${label} connections. Try again.`;
    setLoading(true);
    try {
      const result = await window.api.issueTrackerConnections.list(providerId);
      if (read !== latestRead.current) return;
      setUnreadable(result.state === 'unreadable');
      if (result.state === 'unreadable' || result.state === 'unavailable') {
        setFailure({ error: copy });
        return;
      }
      setConnections(result.connections);
      setFailure(null);
    } catch (error) {
      const appError = toAppError(resolveClientAppError(error));
      if (read !== latestRead.current) return;
      setUnreadable(false);
      setFailure(appError ? inlineFailure(appError, copy) : { error: copy });
    } finally {
      if (read === latestRead.current) setLoading(false);
    }
  }, [providerId, label]);

  const reload = useCallback((): void => void load(), [load]);

  useEffect(() => {
    reload();
    const unsubscribe = subscribeToConnectionChange(
      ISSUE_TRACKER_SITES_CHANGED_EVENT,
      reload,
    );
    return (): void => {
      latestRead.current += 1;
      unsubscribe();
    };
  }, [reload]);

  return { connections, failure, unreadable, loading, reload };
}
