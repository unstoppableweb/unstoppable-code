import { requestTerminalPageOpen } from '../browser/app-link-router';
import { getBrowserService } from '../browser/browser-service-registry';
import { isSplitLocked } from '../services/split-lock-service';
import { getMainWindow } from '../lib/main-window-focus';
import { openExternalGuarded } from '../lib/open-external';
import type { TerminalBrowserTokenClaims } from './token';
import {
  parseTerminalBrowserUrl,
  TERMINAL_BROWSER_MAX_IN_APP_URL_LENGTH,
} from './url';

export type TerminalBrowserAnswer =
  | {
      readonly status: 200;
      readonly target: 'in-app' | 'in-app-unconfirmed' | 'external';
    }
  | { readonly status: 422 | 500 | 502 | 503 };

export async function routeTerminalBrowserRequest(
  target: TerminalBrowserTokenClaims | null,
  rawUrl: unknown,
): Promise<TerminalBrowserAnswer> {
  const url = parseTerminalBrowserUrl(rawUrl);
  if (url === null) return { status: 422 };
  const { getRemoteControlRuntime } =
    await import('../remote-control/electron-remote-control');
  const controlledAt =
    getRemoteControlRuntime()?.service.lastControlledAt() ?? null;
  const controlled =
    target === null ||
    (controlledAt !== null && controlledAt >= target.issuedAt);
  if (
    target !== null &&
    !controlled &&
    !isSplitLocked(target.projectId, target.worktreeId) &&
    url.length <= TERMINAL_BROWSER_MAX_IN_APP_URL_LENGTH &&
    getBrowserService()?.isUrlAllowedInApp(url) === true
  ) {
    const window = getMainWindow();
    const routing = await requestTerminalPageOpen({
      url,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      sender: window && !window.isDestroyed() ? window.webContents : null,
    });
    if (routing === 'placed') return { status: 200, target: 'in-app' };
    if (routing === 'unconfirmed') {
      return { status: 200, target: 'in-app-unconfirmed' };
    }
  }
  try {
    await openExternalGuarded(url);
    return { status: 200, target: 'external' };
  } catch {
    return { status: 502 };
  }
}
