import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type { RemoteControlSessionShellState } from './remote-control-types';

export interface RemoteControlCommandResult {
  result?: Record<string, unknown>;
  commandId: string;
  queuedWhileReconnecting: boolean;
  chatId?: string;
  ok?: boolean;
  error?: string;
  errorCode?: string;
  errorDetails?: unknown;
  fileDirectoryDiscarded?: boolean;
}

export interface RemoteControlPanelProps {
  sessionId?: string;
  target?: RemoteControlSidebarTarget;
  state: RemoteControlSessionShellState;
  commandsDisabled?: boolean;
  visibleStatus?: RemoteControlConnectionStatus;
  hydrating?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  standaloneChatId?: string;
  onSendCommand?: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<RemoteControlCommandResult>;
}
