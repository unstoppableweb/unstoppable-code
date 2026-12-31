import {
  LiveShareLayoutWatchItemSchema,
  type LiveShareLayoutWatchItem,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { pruneLiveShareLayout } from '@canopy/protocol/live-share';
import {
  LIVE_SHARE_EARLIER_VIEWER,
  type LiveShareViewerSessionFeatures,
} from './comment-forwarding';

export function filterLiveShareLayoutChats(
  sharedChatIds: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<ReadonlySet<string>>,
  viewer: LiveShareViewerIdentity,
  onItem: (item: LiveShareLayoutWatchItem) => void,
  onFailure: () => void,
  features: LiveShareViewerSessionFeatures = LIVE_SHARE_EARLIER_VIEWER,
): (item: unknown) => void {
  let chain: Promise<void> = Promise.resolve();
  let failed = false;
  return (item) => {
    chain = chain.then(async () => {
      if (failed) return;
      const parsed = LiveShareLayoutWatchItemSchema.safeParse(item);
      let chats: ReadonlySet<string>;
      try {
        if (!parsed.success) throw new Error('Unreadable layout frame.');
        chats = await sharedChatIds(viewer);
      } catch {
        failed = true;
        onFailure();
        return;
      }
      const { context, ...layout } = pruneLiveShareLayout(
        parsed.data.layout,
        (tab) => tab.kind !== 'chat' || chats.has(tab.chatId),
      );
      onItem({
        layout:
          features.context && context !== undefined
            ? { ...layout, context }
            : layout,
      });
    });
  };
}
