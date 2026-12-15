import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';

/**
 * A tab brought in from somewhere else, without its pending bind (CAN-8423).
 * A pending bind belongs only to the stored tab whose commit recorded it, so
 * every path that builds a tab from another tab, an archive, an import or a
 * transfer goes through here and keeps only the latch. The census golden in
 * `one-window-create.golden.test.ts` lists those paths.
 */
export function stripPendingBind(tab: PersistedChatTab): PersistedChatTab {
  if (tab.remoteTurnPendingBind === undefined) return tab;
  const { remoteTurnPendingBind: _dropped, ...rest } = tab;
  void _dropped;
  return rest;
}
