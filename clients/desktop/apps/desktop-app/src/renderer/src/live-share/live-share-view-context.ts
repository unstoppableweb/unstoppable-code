import { createContext, useContext } from 'react';
import type {
  LiveShareChatSummary,
  LiveSharePendingApproval,
} from '@canopy/protocol/canopy-core';
import type { LiveShareViewerStatus } from '@canopy/protocol/live-share';

export interface LiveShareView {
  readonly grantId: string;
  readonly status: LiveShareViewerStatus;
  readonly ownerName: string;
  readonly chats: readonly LiveShareChatSummary[];
  readonly approvals: readonly LiveSharePendingApproval[];
  readonly subscribed: boolean;
  readonly pageReload: number;
  readonly updatesEnded: boolean;
}

export const LiveShareViewContext = createContext<LiveShareView | null>(null);

export function useLiveShareView(): LiveShareView {
  const view = useContext(LiveShareViewContext);
  if (view === null) throw new Error('No live share is open here.');
  return view;
}
