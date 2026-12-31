import type { DevServerHit } from '@/lib/scriptDevServerDetection';
import { isAllowedInAppBrowserUrl } from '@/lib/browserUrl';
import { requestBrowserPanel } from '@/lib/browserPanelActivation';
import { initBrowserPanelActivation } from '@/lib/panels/browser-panel-activation';
import { ensureWorktreePanelLayout } from '@/lib/panels/persistence-bridge';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import { useBrowserStore } from '@/stores/browserStore';
import { isBrowserOpenTargetAvailable } from '@/lib/remote-control/in-app-browser-availability';

export interface DevServerOpenContext {
  projectId: string;
  worktreeId: string;
}

export function isClickableHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function openDevServerHit(
  hit: DevServerHit,
  context: DevServerOpenContext,
): void {
  if (
    !isClickableHttpUrl(hit.url) ||
    !isBrowserOpenTargetAvailable(hit.openTarget)
  ) {
    return;
  }
  if (hit.openTarget === 'external') {
    void window.api.browser.openExternal({ url: hit.url });
    return;
  }
  const localServersOnly = useBrowserStore.getState().localServersOnly;
  if (isAllowedInAppBrowserUrl(hit.url, localServersOnly)) {
    const opened = useBrowserStore
      .getState()
      .openUrlFromDevServer(context.projectId, context.worktreeId, hit);
    if (opened === null) {
      return;
    }
    const { browserId } = opened;
    void requestBrowserPanel(
      context.projectId,
      context.worktreeId,
      browserId,
      undefined,
      { placement: 'content-panel' },
    )
      .catch(() => false)
      .then(async (activated) => {
        if (activated) return;
        const { discardOpenedBrowser } =
          await import('@/lib/panels/browser-panel-sync');
        await discardOpenedBrowser(
          context.projectId,
          context.worktreeId,
          browserId,
        );
      })
      .catch(() => undefined);
    return;
  }
  void window.api.browser.openExternal({ url: hit.url });
}

export async function autoOpenDevServerHit(
  hit: DevServerHit,
  context: DevServerOpenContext,
): Promise<void> {
  if (!isBrowserOpenTargetAvailable(hit.openTarget)) {
    return;
  }
  if (hit.openTarget !== 'external' && isClickableHttpUrl(hit.url)) {
    initBrowserPanelActivation();
    await ensureWorktreePanelLayout(
      makeWorktreePanelKey(context.projectId, context.worktreeId),
    );
  }
  openDevServerHit(hit, context);
}

export function getDevServerOpenButtonText(hit: DevServerHit): string {
  return hit.label ? `Open ${hit.label}` : 'Open';
}

export function getDevServerOpenAriaLabel(hit: DevServerHit): string {
  return hit.label
    ? `Open dev server ${hit.label} ${hit.url}`
    : `Open dev server ${hit.url}`;
}

export function getDevServerMenuItemText(hit: DevServerHit): string {
  return hit.label ? `${hit.label}: ${hit.displayUrl}` : hit.displayUrl;
}
