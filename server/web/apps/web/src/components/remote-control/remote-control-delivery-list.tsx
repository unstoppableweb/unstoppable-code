import type { JSX } from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  InputDeliveryList,
  rethrowInputDeliveryRefusal,
  type InputDeliverySteeringStatusProps,
} from '@canopy/ui-shared/components';
import { FirstSteerNoteOr } from '@canopy/ui-app/onboarding-tips';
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

function FirstSteerStatus({
  rowId,
  label,
}: InputDeliverySteeringStatusProps): JSX.Element {
  return (
    <FirstSteerNoteOr messageId={rowId} placement="pending-row">
      <span role="status" aria-live="polite">
        {label}
      </span>
    </FirstSteerNoteOr>
  );
}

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
      steeringStatus={FirstSteerStatus}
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
