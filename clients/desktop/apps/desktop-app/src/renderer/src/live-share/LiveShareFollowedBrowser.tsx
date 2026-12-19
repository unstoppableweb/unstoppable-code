import { type JSX, useEffect, useState } from 'react';
import { REMOTE_PREVIEW_BROWSER_PROJECT_ID } from '@canopy/execution-engine/types/browser';
import type { LiveShareBrowserTarget } from '@canopy/protocol/canopy-core';
import { liveSharePreviewScopeKey } from '@canopy/protocol/live-share';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  CenteredLoadingSpinner,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import { BrowserPane } from '@/components/browser/BrowserPane';
import { LiveShareFileView } from './LiveShareFilesPanel';
import { followedSession, hasFollowedSession } from './followed-pages';
import { useLiveShareView } from './live-share-view-context';

/*
 * The owner's browser page in a viewer's grid (CAN-10565): loaded on this
 * computer in a tab of the share's own cookie-free partition. External
 * pages load directly; the owner's dev servers through the owner's computer,
 * which tunnels only the ones it shows now; a local HTML file inside the
 * share reads as a saved file, script-free. Each followed tab keeps one
 * browser session for the view's life and goes where the owner goes.
 */

function FollowedPage({
  tabId,
  url,
  visible,
}: {
  readonly tabId: string;
  readonly url: string;
  readonly visible: boolean;
}): JSX.Element {
  const { grantId } = useLiveShareView();
  const [browserId, setBrowserId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const existed = hasFollowedSession(grantId, tabId);
    followedSession(grantId, tabId, url)
      .then((id) => {
        if (cancelled) return;
        setBrowserId(id);
        setFailed(false);
        // A session made earlier goes where the owner went since.
        if (existed) return window.api.browser.navigate({ browserId: id, url });
        return undefined;
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-browser' });
        if (!cancelled) setFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [grantId, tabId, url]);

  if (failed)
    return <EmptyStateRow title="Couldn't open this page. Try again." />;
  if (browserId === null) return <CenteredLoadingSpinner spacing="section" />;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="live-share-followed-browser"
    >
      <BrowserPane
        projectId={REMOTE_PREVIEW_BROWSER_PROJECT_ID}
        worktreeId={liveSharePreviewScopeKey(grantId)}
        browserId={browserId}
        visible={visible}
        maskServerFromReplay
      />
    </div>
  );
}

export function LiveShareFollowedBrowser({
  tabId,
  target,
  visible,
  servesTunnel,
}: {
  readonly tabId: string;
  readonly target: LiveShareBrowserTarget;
  readonly visible: boolean;
  /** The owner's computer serves its dev servers to this view. */
  readonly servesTunnel: boolean;
}): JSX.Element {
  const { grantId, status, ownerName } = useLiveShareView();
  if (target.kind === 'file')
    return (
      <LiveShareFileView
        grantId={grantId}
        live={status === 'connected'}
        fileRootId={target.fileRootId}
        relativePath={target.relativePath}
      />
    );
  if (target.kind === 'dev-server' && !servesTunnel)
    return (
      <EmptyStateRow
        title={`This page runs on ${ownerName}'s computer and can't open here.`}
      />
    );
  return <FollowedPage tabId={tabId} url={target.url} visible={visible} />;
}
