import { LoadingSpinner } from '@/components/shared/loading';
import {
  forgetWarmBrowserWorktree,
  keepBrowserWorktreeViewsWarm,
} from '@/lib/browserWarmWorktrees';
import { ensureBrowserEventSubscription } from '@/stores/browserEventSubscription';
import {
  createBrowserFindController,
  getBrowserFindController,
} from '@/stores/browserFindController';
import {
  ensureBrowserWorktreeHydrated,
  selectBrowserBucket,
  useBrowserStore,
} from '@/stores/browserStore';
import { ensureLabsExperimentsSubscription } from '@/stores/labsExperimentsStore';
import { useSurfaceFindStore } from '@/stores/surfaceFindStore';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { BrowserPane } from './BrowserPane';
import { ErrorState } from '@canopy/ui-shared/components';

export interface BrowserPanelSurfaceProps {
  projectId: string;
  worktreeId: string;
  browserId: string;
  visible?: boolean;
}

const mountedSurfacesByWorktree = new Map<string, number>();

export function BrowserPanelSurface({
  projectId,
  worktreeId,
  browserId,
  visible,
}: BrowserPanelSurfaceProps): JSX.Element {
  const bucket = useBrowserStore((s) =>
    selectBrowserBucket(s, projectId, worktreeId),
  );
  const retryHydration = useBrowserStore((s) => s.retryHydration);
  const [retrying, setRetrying] = useState(false);
  const releaseWorktreeViews = useBrowserStore((s) => s.releaseWorktreeViews);

  useEffect(() => {
    const key = `${projectId}/${worktreeId}`;
    mountedSurfacesByWorktree.set(
      key,
      (mountedSurfacesByWorktree.get(key) ?? 0) + 1,
    );
    forgetWarmBrowserWorktree(key);
    ensureLabsExperimentsSubscription();
    void ensureBrowserWorktreeHydrated(projectId, worktreeId).catch(
      () => undefined,
    );
    ensureBrowserEventSubscription();
    return (): void => {
      const remaining = (mountedSurfacesByWorktree.get(key) ?? 1) - 1;
      if (remaining > 0) {
        mountedSurfacesByWorktree.set(key, remaining);
      } else {
        mountedSurfacesByWorktree.delete(key);
        {
          keepBrowserWorktreeViewsWarm(key, projectId, worktreeId);
        }
      }
    };
  }, [projectId, releaseWorktreeViews, worktreeId]);

  const handleRetry = useCallback((): void => {
    setRetrying(true);
    void retryHydration(projectId, worktreeId).finally(() => {
      setRetrying(false);
    });
  }, [projectId, retryHydration, worktreeId]);

  const hydrated = bucket?.hydrated === true;
  const hydrationError = bucket?.hydrationError;
  const snapshot = bucket?.browsers[browserId];
  const rootRef = useRef<HTMLDivElement>(null);

  const findSearchable = (visible ?? true) && snapshot !== undefined;
  const findTitle = snapshot?.title.trim() || snapshot?.url || '';
  const findTitleRef = useRef(findTitle);
  findTitleRef.current = findTitle;
  useEffect(() => {
    const anchor = rootRef.current;
    if (!findSearchable || !anchor) return undefined;
    const handle = createBrowserFindController({
      browserId,
      anchor,
      title: findTitleRef.current,
    });
    useSurfaceFindStore.getState().registerController(handle.controller);
    return (): void => {
      useSurfaceFindStore.getState().unregisterController(handle.controller);
      handle.dispose();
    };
  }, [browserId, findSearchable]);
  useEffect(() => {
    if (!findSearchable) return;
    useSurfaceFindStore
      .getState()
      .setControllerTitle('browser', browserId, findTitle);
  }, [browserId, findSearchable, findTitle]);

  const loading = snapshot?.loading === true;
  const wasLoadingRef = useRef(loading);
  useEffect(() => {
    const finishedLoading = wasLoadingRef.current && !loading;
    wasLoadingRef.current = loading;
    if (finishedLoading) {
      getBrowserFindController(browserId)?.handlePageLoad();
    }
  }, [browserId, loading]);

  let content: JSX.Element;
  if (!hydrated && hydrationError !== undefined) {
    content = (
      <div className="flex h-full flex-col justify-center">
        <ErrorState
          space="panel"
          testId="browser-panel-hydration-error"
          message="Couldn't restore Browser."
          onRetry={handleRetry}
          retrying={retrying}
        />
      </div>
    );
  } else if (snapshot !== undefined) {
    content = (
      <BrowserPane
        projectId={projectId}
        worktreeId={worktreeId}
        browserId={browserId}
        visible={visible ?? true}
      />
    );
  } else if (!hydrated) {
    content = (
      <div
        data-testid="browser-panel-loading"
        role="status"
        aria-label="Opening Browser…"
        className="flex h-full flex-col items-center justify-center gap-2 text-s fg-secondary"
      >
        <LoadingSpinner />
        <span>Opening Browser…</span>
      </div>
    );
  } else {
    content = (
      <div
        data-testid="browser-panel-stale"
        className="flex h-full items-center justify-center text-s fg-secondary"
      >
        Browser session is no longer available.
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-testid="browser-panel-surface"
      data-browser-surface=""
      data-browser-id={browserId}
      tabIndex={-1}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {content}
    </div>
  );
}
