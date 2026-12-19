import { createContext, useContext } from 'react';
import type {
  LiveShareChatSummary,
  LiveSharePendingApproval,
} from '@canopy/protocol/canopy-core';
import type { LiveShareViewerStatus } from '@canopy/protocol/live-share';

/**
 * One open live share as its panels read it (CAN-10565): the connection,
 * the owner's name and the share's chats, read once by the page for every
 * chat and file panel of the view.
 */
export interface LiveShareView {
  readonly grantId: string;
  readonly status: LiveShareViewerStatus;
  readonly ownerName: string;
  readonly chats: readonly LiveShareChatSummary[];
  readonly approvals: readonly LiveSharePendingApproval[];
  /**
   * The share's live chat changes are open (or failed to open): a chat's
   * page is read after this, so no change falls between.
   */
  readonly subscribed: boolean;
  /** Bumped when every open chat should read its page again. */
  readonly pageReload: number;
  /** The owner's computer stopped sending chat changes. */
  readonly updatesEnded: boolean;
}

export const LiveShareViewContext = createContext<LiveShareView | null>(null);

export function useLiveShareView(): LiveShareView {
  const view = useContext(LiveShareViewContext);
  if (view === null) throw new Error('No live share is open here.');
  return view;
}
