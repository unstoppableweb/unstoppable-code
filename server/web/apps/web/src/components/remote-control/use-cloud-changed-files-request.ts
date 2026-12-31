'use client';

import { useEffect, useRef } from 'react';
import {
  usePanelHostState,
  usePanelVisible,
} from '@canopy/ui-app/panel-contexts';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { startPullRequestRefresh } from '@/lib/remote-control/pull-request-refresh-schedule';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';

export function useCloudChangedFilesRequest({
  target,
  selectedChatId,
  enabled,
  onSendCommand,
}: {
  readonly target: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  };
  readonly selectedChatId?: string;
  readonly enabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
}): void {
  const { workspaceLocalId, worktreeLocalId } = target;
  const tabVisible = usePanelVisible();
  const hostVisible = usePanelHostState().visible !== false;
  const requested =
    enabled && tabVisible && hostVisible && isCloudLocalId(workspaceLocalId);
  const senderRef = useRef({ onSendCommand, selectedChatId });
  useEffect(() => {
    senderRef.current = { onSendCommand, selectedChatId };
  }, [onSendCommand, selectedChatId]);
  useEffect(() => {
    if (!requested) return;
    const scopeTarget = { workspaceLocalId, worktreeLocalId };
    const refresh = async (): Promise<void> => {
      const sender = senderRef.current;
      await sender.onSendCommand({
        type: 'portal.state.request',
        target: scopeTarget,
        payload: {
          scope: 'diff',
          target: scopeTarget,
          ...(sender.selectedChatId === undefined
            ? {}
            : { chatLocalId: sender.selectedChatId }),
        },
      });
    };
    return startPullRequestRefresh(scopeTarget, () => refresh);
  }, [requested, workspaceLocalId, worktreeLocalId]);
}
