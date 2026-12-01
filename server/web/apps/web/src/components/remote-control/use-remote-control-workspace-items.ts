import type {
  RemoteControlWorkspaceNoteItem,
  RemoteControlWorkspacePromptItem,
  RemoteControlWorkspaceAttachmentItem,
} from '@canopy/protocol/remote-control/shell';

export type RemoteControlWorkspaceListStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'error';

export interface RemoteControlWorkspaceList<TItem> {
  status: RemoteControlWorkspaceListStatus;
  items: TItem[];
}

/** Each card loads on its own, so one failed list never masks another. */
export interface RemoteControlWorkspaceItemsState {
  notes: RemoteControlWorkspaceList<RemoteControlWorkspaceNoteItem>;
  prompts: RemoteControlWorkspaceList<RemoteControlWorkspacePromptItem>;
  attachments: RemoteControlWorkspaceList<RemoteControlWorkspaceAttachmentItem>;
}

/**
 * The lists while nothing reads them. They were a paired desktop's Portal
 * reads, retired with Portal (CAN-5986).
 */
export const IDLE_WORKSPACE_ITEMS: RemoteControlWorkspaceItemsState = {
  notes: { status: 'idle', items: [] },
  prompts: { status: 'idle', items: [] },
  attachments: { status: 'idle', items: [] },
};
