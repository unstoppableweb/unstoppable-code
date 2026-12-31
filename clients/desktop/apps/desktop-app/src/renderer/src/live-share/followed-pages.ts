import { REMOTE_PREVIEW_BROWSER_PROJECT_ID } from '@canopy/execution-engine/types/browser';
import { liveSharePreviewScopeKey } from '@canopy/protocol/live-share';
import { useBrowserStore } from '@/stores/browserStore';

/*
 * The browser sessions of a view's followed tabs (CAN-10565): one per tab
 * for the view's life, in the share's preview scope, so main makes it in the
 * view's cookie-free partition. Main closes them all with the view.
 */

/** Browser sessions of followed tabs, by grant and tab. */
const sessions = new Map<string, Promise<string>>();

function sessionKey(grantId: string, tabId: string): string {
  return `${grantId}/${tabId}`;
}

export function hasFollowedSession(grantId: string, tabId: string): boolean {
  return sessions.has(sessionKey(grantId, tabId));
}

/** The tab's browser session, made at `url` the first time. */
export function followedSession(
  grantId: string,
  tabId: string,
  url: string,
): Promise<string> {
  const key = sessionKey(grantId, tabId);
  const existing = sessions.get(key);
  if (existing) return existing;
  const created = (async (): Promise<string> => {
    try {
      const snapshot = await useBrowserStore
        .getState()
        .createBrowser(
          REMOTE_PREVIEW_BROWSER_PROJECT_ID,
          liveSharePreviewScopeKey(grantId),
          { url },
        );
      return snapshot.id;
    } catch (error) {
      // A failed open is made again next time.
      sessions.delete(key);
      throw error;
    }
  })();
  sessions.set(key, created);
  return created;
}

/** Forgets a closed view's sessions; main closes their tabs with the view. */
export function forgetLiveShareFollowedPages(grantId: string): void {
  for (const key of Array.from(sessions.keys()))
    if (key.startsWith(`${grantId}/`)) sessions.delete(key);
}
