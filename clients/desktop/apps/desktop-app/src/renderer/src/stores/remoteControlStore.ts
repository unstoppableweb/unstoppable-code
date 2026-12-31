import { create } from 'zustand';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import type {
  CanopyApi,
  RemoteControlApi,
  RemoteControlComputerNameProblem,
  RemoteControlContext,
  RemoteControlForgetDeviceRequest,
  RemoteControlOpenPairingWindowResult,
  RemoteControlRespondToPairingRequest,
  RemoteControlUpdateHostRequest,
  RemoteControlState,
} from '@canopy/desktop-shared/types';

export function getRemoteControlApi(): RemoteControlApi | null {
  const api: Partial<Pick<CanopyApi, 'remoteControl'>> | undefined =
    typeof window === 'undefined' ? undefined : window.api;
  return api?.remoteControl ?? null;
}

function requireRemoteControlApi(): RemoteControlApi {
  const api = getRemoteControlApi();
  if (!api) {
    throw new Error(`${REMOTE_CONTROL_LABEL} isn't available in this window.`);
  }
  return api;
}

export interface PairedComputerAddress {
  deviceId: string;
  localId: string;
}

export function pairedComputerAddress(
  id: string,
): PairedComputerAddress | null {
  const parsed = parseAuthorityQualifiedId(id);
  if (parsed?.authority.kind !== 'paired-computer') return null;
  return { deviceId: parsed.authority.deviceId, localId: parsed.localId };
}

export function readRemoteControlContext(): RemoteControlContext {
  const api = getRemoteControlApi();
  if (!api) return { mode: 'local' };
  try {
    return api.getContext();
  } catch {
    return { mode: 'local' };
  }
}

export function defaultRemoteControlState(): RemoteControlState {
  return {
    available: false,
    signedIn: false,
    relayStatus: 'stopped',
    relayDetail: null,
    thisDevice: null,
    allowIncoming: false,
    allowRemoteUpdates: false,
    allowWebPreview: false,
    hosts: [],
    controllers: [],
    discoverable: [],
    outgoingPairing: null,
    incomingPairings: [],
    pairingWindow: null,
  };
}

interface RemoteControlStoreState {
  hydrated: boolean;
  context: RemoteControlContext;
  state: RemoteControlState;
  pairDialogOpen: boolean;
  hydrate: () => Promise<void>;
  setState: (next: RemoteControlState) => void;
  discover: () => Promise<void>;
  openPairDialog: () => void;
  closePairDialog: () => void;
  openMachine: (deviceId: string | null) => Promise<void>;
  setAllowIncoming: (allow: boolean) => Promise<void>;
  setComputerName: (
    name: string,
  ) => Promise<RemoteControlComputerNameProblem | null>;
  setAllowRemoteUpdates: (allow: boolean) => Promise<void>;
  setAllowWebPreview: (allow: boolean) => Promise<void>;
  setInventorySyncEnabled: (enabled: boolean) => Promise<void>;
  openPairingWindow: () => Promise<RemoteControlOpenPairingWindowResult>;
  startPairing: (deviceId: string) => Promise<void>;
  cancelPairing: () => Promise<void>;
  respondToPairing: (
    request: RemoteControlRespondToPairingRequest,
  ) => Promise<void>;
  forgetDevice: (request: RemoteControlForgetDeviceRequest) => Promise<void>;
  disconnectController: (deviceId: string) => Promise<void>;
  updateHost: (request: RemoteControlUpdateHostRequest) => Promise<void>;
}

export const useRemoteControlStore = create<RemoteControlStoreState>((set) => {
  const apply = async (
    action: (api: RemoteControlApi) => Promise<RemoteControlState>,
  ): Promise<void> => {
    const next = await action(requireRemoteControlApi());
    set({ hydrated: true, state: next });
  };
  return {
    hydrated: false,
    context: readRemoteControlContext(),
    state: defaultRemoteControlState(),
    pairDialogOpen: false,
    hydrate: async (): Promise<void> => {
      const api = getRemoteControlApi();
      set({ context: readRemoteControlContext() });
      if (!api) return;
      try {
        const snapshot = await api.getState();
        set({ hydrated: true, state: snapshot });
      } catch {
        set({ hydrated: true });
      }
    },
    setState: (next): void => {
      set({ hydrated: true, state: next });
    },
    discover: (): Promise<void> =>
      apply((api) => api.getState({ discover: true })),
    openPairDialog: (): void => {
      set({ pairDialogOpen: true });
    },
    closePairDialog: (): void => {
      set({ pairDialogOpen: false });
    },
    openMachine: async (deviceId): Promise<void> => {
      await requireRemoteControlApi().openMachine(deviceId);
    },
    setAllowIncoming: (allow): Promise<void> =>
      apply((api) => api.setAllowIncoming(allow)),
    setComputerName: async (
      name,
    ): Promise<RemoteControlComputerNameProblem | null> => {
      const { state, problem } =
        await requireRemoteControlApi().setComputerName(name);
      set({ hydrated: true, state });
      return problem;
    },
    setAllowRemoteUpdates: (allow): Promise<void> =>
      apply((api) => api.setAllowRemoteUpdates(allow)),
    setAllowWebPreview: (allow): Promise<void> =>
      apply((api) => api.setAllowWebPreview(allow)),
    setInventorySyncEnabled: (enabled): Promise<void> =>
      apply((api) => api.setInventorySyncEnabled(enabled)),
    openPairingWindow: (): Promise<RemoteControlOpenPairingWindowResult> =>
      requireRemoteControlApi().openPairingWindow(),
    startPairing: (deviceId): Promise<void> =>
      apply((api) => api.startPairing(deviceId)),
    cancelPairing: (): Promise<void> => apply((api) => api.cancelPairing()),
    respondToPairing: (request): Promise<void> =>
      apply((api) => api.respondToPairing(request)),
    forgetDevice: (request): Promise<void> =>
      apply((api) => api.forgetDevice(request)),
    disconnectController: (deviceId): Promise<void> =>
      apply((api) => api.disconnectController(deviceId)),
    updateHost: async (request): Promise<void> => {
      await requireRemoteControlApi().updateHost(request);
    },
  };
});
