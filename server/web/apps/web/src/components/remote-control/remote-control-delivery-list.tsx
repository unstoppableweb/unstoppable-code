import type { JSX } from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  InputDeliveryList,
  rethrowInputDeliveryRefusal,
} from '@canopy/ui-shared/components';
import type { ChatInputDeliveryView } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlCommandRequest } from '@/lib/canopy-client/remote-shell-commands';

export interface RemoteControlDeliveryListProps {
  readonly rows: readonly ChatInputDeliveryView[];
  readonly target:
    | {
        readonly projectId: string;
        readonly worktreeId: string;
        readonly chatId: string;
      }
    | undefined;
  readonly onError: (message: string) => void;
  readonly onFocusedRowRemoved: () => void;
  readonly send: (request: RemoteControlCommandRequest) => Promise<void>;
}

/**
 * A standalone chat's delivery list in web Remote Control. A row the desktop
 * opened for editing takes no focus or draft from this browser until its
 * Edit is pressed here. A host that checks the editor's session (protocol
 * 31, CAN-8815) gets its token, and drafts save only within this browser's
 * own session; an older one keeps the editor as it was.
 */
export function RemoteControlDeliveryList({
  rows,
  target,
  onError,
  onFocusedRowRemoved,
  send,
}: RemoteControlDeliveryListProps): JSX.Element {
  const client = useCanopyClient();
  return (
    <InputDeliveryList
      onError={onError}
      rows={rows}
      requireLocalEdit
      editTokens={
        target !== undefined &&
        client.capabilitiesFor?.(target.projectId).chatDeliveryEditTokens ===
          true
      }
      onFocusedRowRemoved={onFocusedRowRemoved}
      onAction={async (row, action, text): Promise<void> => {
        if (!target) return;
        await send({
          type: 'portal.chat.input_delivery',
          payload: {
            ...target,
            rowId: row.id,
            rowRevision: row.revision,
            action,
            ...(text !== undefined ? { text } : {}),
            ...(row.editToken !== undefined
              ? { editToken: row.editToken }
              : {}),
          },
        }).catch(rethrowInputDeliveryRefusal);
      }}
    />
  );
}
