import {
  LiveShareLayoutWatchItemSchema,
  type LiveShareLayoutWatchItem,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { pruneLiveShareLayout } from '@canopy/protocol/live-share';

/*
 * The owner's layout as the relay transport passes it to one viewer
 * (CAN-10565). Core-daemon keeps only what live share serves; this drops
 * what only the chat host knows: chat tabs the share doesn't show this
 * viewer (the admitted `core.liveShareTranscript.chats.list`, served in
 * process until CAN-10172), as viewers' messages do. A group left empty
 * goes with them.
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
      onItem({
        layout: pruneLiveShareLayout(
          parsed.data.layout,
          (tab) => tab.kind !== 'chat' || chats.has(tab.chatId),
        ),
      });
    });
  };
}
