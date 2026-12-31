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

export interface RemoteControlWorkspaceItemsState {
  notes: RemoteControlWorkspaceList<RemoteControlWorkspaceNoteItem>;
  prompts: RemoteControlWorkspaceList<RemoteControlWorkspacePromptItem>;
  attachments: RemoteControlWorkspaceList<RemoteControlWorkspaceAttachmentItem>;
}

export const IDLE_WORKSPACE_ITEMS: RemoteControlWorkspaceItemsState = {
  notes: { status: 'idle', items: [] },
  prompts: { status: 'idle', items: [] },
  attachments: { status: 'idle', items: [] },
};
