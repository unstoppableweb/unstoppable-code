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

/*
 * The owner's layout as the relay transport passes it to one viewer
 * (CAN-10565). Core-daemon keeps only what live share serves; this drops
 * what only the chat host knows: chat tabs the share doesn't show this
 * viewer (the admitted `core.liveShareTranscript.chats.list`, on core-daemon
 * where it hosts the chats), as viewers' messages do. A group left empty
 * goes with them. The entry's context row (CAN-10739) goes only to a
 * session whose hello asked for it: an earlier viewer's strict schema would
 * refuse the whole frame.
 */

/**
 * A viewer's layout frames, each with only the chats the share shows that
 * viewer, in the order they came. A frame that can't be read, or a chat list
 * that can't, ends the stream through `onFailure`: no frame goes out
 * unfiltered.
 */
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
