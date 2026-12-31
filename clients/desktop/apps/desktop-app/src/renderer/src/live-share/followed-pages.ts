import { REMOTE_PREVIEW_BROWSER_PROJECT_ID } from '@canopy/execution-engine/types/browser';
import { liveSharePreviewScopeKey } from '@canopy/protocol/live-share';
import { useBrowserStore } from '@/stores/browserStore';

const sessions = new Map<string, Promise<string>>();

function sessionKey(grantId: string, tabId: string): string {
  return `${grantId}/${tabId}`;
}

export function hasFollowedSession(grantId: string, tabId: string): boolean {
  return sessions.has(sessionKey(grantId, tabId));
}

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
      sessions.delete(key);
      throw error;
    }
  })();
  sessions.set(key, created);
  return created;
}

export function forgetLiveShareFollowedPages(grantId: string): void {
  for (const key of Array.from(sessions.keys()))
    if (key.startsWith(`${grantId}/`)) sessions.delete(key);
}
