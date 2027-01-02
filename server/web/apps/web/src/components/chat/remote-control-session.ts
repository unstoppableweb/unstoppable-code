import type { CanopyClient } from '@canopy/app-core';
import type {
  ChatRepairRequest,
  ChatStoreState,
  ClientStore,
} from '@canopy/app-state';
import type {
  RemoteControlConnectionStatus,
  RemoteControlSessionStatus,
  SubmitBrowserRemoteControlCommandResponse,
} from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { RemoteControlTranscriptReadsAvailability } from '@/components/remote-control/remote-control-transcript-reads-context';
import type { RemoteControlCommandRequest } from '@/lib/canopy-client/remote-shell-commands';
import type { PairedChatSource } from './paired-chat-thread';
import type { FilesOnlyRoots } from './use-direct-files';
import type { DirectProviderUsageControls } from './use-direct-provider-usage';

export type { RemoteControlCommandRequest } from '@/lib/canopy-client/remote-shell-commands';

export interface RemoteControlSession {
  readonly status: RemoteControlConnectionStatus;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  readonly degraded: boolean;
  readonly loading: boolean;
  readonly sessionId: string | null;
  readonly authorityId: string | null;
  readonly sessionStatus: RemoteControlSessionStatus | null;
  readonly sessionCapabilities: Record<string, boolean> | undefined;
  readonly shellState: RemoteControlSessionShellState | null;
  readonly providerUsage?: DirectProviderUsageControls;
  readonly hydrated: boolean;
  readonly rowsRead: boolean;
  readonly rowsFailed: boolean;
  readonly retryRows: () => void;
  readonly filesOnlyRoots?: FilesOnlyRoots | undefined;
  readonly pairedChats?: PairedChatSource | null;
  readonly pairedChatsPending?: boolean;
  readonly transcriptReads: RemoteControlTranscriptReadsAvailability;
  readonly client: CanopyClient | null;
  readonly pairable: boolean;
  readonly available: boolean;
  readonly onPaired: () => void;
  readonly sendCommand: (
    request: RemoteControlCommandRequest,
  ) => Promise<SubmitBrowserRemoteControlCommandResponse>;
  readonly registerChatStore: (store: ClientStore<ChatStoreState>) => void;
  readonly unregisterChatStore: (store: ClientStore<ChatStoreState>) => void;
  readonly requestSemanticRepair: (request: ChatRepairRequest) => void;
}

const noop = (): void => undefined;

export const UNAVAILABLE_REMOTE_CONTROL_SESSION: RemoteControlSession = {
  status: 'inactive',
  visibleStatus: 'inactive',
  commandsDisabled: true,
  degraded: false,
  loading: false,
  sessionId: null,
  authorityId: null,
  sessionStatus: null,
  sessionCapabilities: undefined,
  shellState: null,
  hydrated: false,
  rowsRead: false,
  rowsFailed: false,
  retryRows: noop,
  transcriptReads: { available: false, v2Available: false, epoch: 0 },
  client: null,
  pairable: true,
  available: false,
  onPaired: noop,
  sendCommand: () =>
    Promise.reject(new Error('Remote control is not available here.')),
  registerChatStore: noop,
  unregisterChatStore: noop,
  requestSemanticRepair: noop,
};
