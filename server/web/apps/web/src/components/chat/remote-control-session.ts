// ---------------------------------------------------------------------------
// What `/chat` reads about the selected computer, whatever reaches it. Only
// direct Remote Control over the device relay does since Portal retired
// (CAN-5986); without it, `/chat` reads the unavailable session below.
// ---------------------------------------------------------------------------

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
import type { DirectProviderUsageControls } from './use-direct-provider-usage';

export type { RemoteControlCommandRequest } from '@/lib/canopy-client/remote-shell-commands';

export interface RemoteControlSession {
  /** Raw link status. Drives the RC-degradation banner. */
  readonly status: RemoteControlConnectionStatus;
  /** Debounced status for status dots / labels. */
  readonly visibleStatus: RemoteControlConnectionStatus;
  /** True while remote commands must be blocked (inactive / ended link). */
  readonly commandsDisabled: boolean;
  /** True while the session endpoint itself is failing (transport blip). */
  readonly degraded: boolean;
  /** True until the first session read resolves. */
  readonly loading: boolean;
  /** Always `null`: a direct computer has no server-held session. */
  readonly sessionId: string | null;
  /** The computer's authority id for the composite's registry. */
  readonly authorityId: string | null;
  readonly sessionStatus: RemoteControlSessionStatus | null;
  readonly sessionCapabilities: Record<string, boolean> | undefined;
  /** The computer's shell state, or `null` while none is read. */
  readonly shellState: RemoteControlSessionShellState | null;
  /**
   * The Usage panel's quota controls for a direct computer (CAN-7433); the
   * projection itself rides on `shellState`. Absent without one.
   */
  readonly providerUsage?: DirectProviderUsageControls;
  /** True when a current shell exists, including a notices-only shell. */
  readonly hydrated: boolean;
  /** True only after workspace rows were read in the current open session. */
  readonly rowsRead: boolean;
  /**
   * True when the current open session's overview read failed and no rows or
   * notices are on screen; `retryRows` reads them again.
   */
  readonly rowsFailed: boolean;
  readonly retryRows: () => void;
  readonly transcriptReads: RemoteControlTranscriptReadsAvailability;
  /** The computer's adapter; non-null only while it is attached. */
  readonly client: CanopyClient | null;
  /** True => offer "Connect a device". */
  readonly pairable: boolean;
  /**
   * False when Remote Control cannot serve this browser at all (a guest, or
   * no device relay). `pairable` is true then too, so every pairing
   * affordance must require this as well.
   */
  readonly available: boolean;
  /** Re-read the computer after pairing. */
  readonly onPaired: () => void;
  readonly sendCommand: (
    request: RemoteControlCommandRequest,
  ) => Promise<SubmitBrowserRemoteControlCommandResponse>;
  /** Bridge the provider-owned chat store into worktree repair fan-out. */
  readonly registerChatStore: (store: ClientStore<ChatStoreState>) => void;
  readonly unregisterChatStore: (store: ClientStore<ChatStoreState>) => void;
  /** Adapt app-state semantic staleness requests into targeted repair. */
  readonly requestSemanticRepair: (request: ChatRepairRequest) => void;
}

const noop = (): void => undefined;

/** Remote Control when nothing can reach a computer from this browser. */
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
