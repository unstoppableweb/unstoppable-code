import { useEffect } from 'react';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  CanopyApi,
  PairedComputersApi,
  PreferencesLoadResult,
} from '@canopy/desktop-shared/types';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { isPairedAccountUnconfirmed } from '@/stores/chat/paired-computer/account-generation';
import {
  pairedComputerAddress,
  readRemoteControlContext,
  useRemoteControlStore,
} from './remoteControlStore';

interface OneWindowState {
  readonly enabled: boolean;
  readonly loaded: boolean;
}

const useOneWindowStore = create<OneWindowState>(() => ({
  enabled: false,
  loaded: false,
}));

let following = false;
let latestRead = 0;
let readsInFlight = 0;

function showsThisComputer(): boolean {
  return readRemoteControlContext().mode === 'local';
}

function applyRead(
  preferences: Pick<
    PreferencesLoadResult,
    '__oneWindowEnabled' | '__preferencesUnconfirmed'
  >,
): void {
  if (preferences.__preferencesUnconfirmed === true) {
    useOneWindowStore.setState({ enabled: false, loaded: false });
    return;
  }
  useOneWindowStore.setState({
    enabled: preferences.__oneWindowEnabled === true,
    loaded: true,
  });
}

function readSwitch(): Promise<void> {
  const read = ++latestRead;
  readsInFlight += 1;
  return window.api
    .loadPreferences()
    .then((preferences) => {
      if (read === latestRead) applyRead(preferences);
    })
    .catch((cause: unknown) => {
      reportClientAppError(cause);
      if (read === latestRead)
        useOneWindowStore.setState({ enabled: false, loaded: false });
    })
    .finally(() => {
      readsInFlight -= 1;
    });
}

function followReads(): void {
  void readSwitch();
}

function followOneWindowSwitch(): void {
  if (!following) {
    following = true;
    if (!showsThisComputer()) {
      useOneWindowStore.setState({ loaded: true });
      return;
    }
    window.api.onPreferencesSynced(followReads);
    window.api.onPreferencesChanged(followReads);
    subscribePreferencesUpdated(followReads);
  }
  if (
    showsThisComputer() &&
    !useOneWindowStore.getState().loaded &&
    readsInFlight === 0
  )
    followReads();
}

export function refreshOneWindowSwitch(): Promise<void> {
  if (!showsThisComputer()) return Promise.resolve();
  return readSwitch();
}

export function isOneWindowEnabled(): boolean {
  followOneWindowSwitch();
  return useOneWindowStore.getState().enabled;
}

export function canOpenPairedComputerTask(projectId: string): boolean {
  return (
    !isPairedAccountUnconfirmed() && isPairedComputerTaskReachable(projectId)
  );
}

export function isPairedComputerTaskReachable(projectId: string): boolean {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  if (deviceId === undefined || !isOneWindowEnabled()) return false;
  const { signedIn, hosts } = useRemoteControlStore.getState().state;
  return signedIn && hosts.some((host) => host.deviceId === deviceId);
}

export function subscribeOneWindowEnabled(
  listener: (enabled: boolean, previous: boolean) => void,
): () => void {
  return useOneWindowStore.subscribe((state, previous) => {
    if (state.enabled !== previous.enabled) {
      listener(state.enabled, previous.enabled);
    }
  });
}

export function useOneWindowSwitch(): OneWindowState {
  useEffect(followOneWindowSwitch, []);
  const enabled = useOneWindowStore((state) => state.enabled);
  const loaded = useOneWindowStore((state) => state.loaded);
  return { enabled, loaded };
}

export function useOneWindowEnabled(): boolean {
  return useOneWindowSwitch().enabled;
}

export function useOneWindowEnabledWhen(active: boolean): boolean {
  useEffect(() => {
    if (active) followOneWindowSwitch();
  }, [active]);
  return useOneWindowStore((state) => (active ? state.enabled : false));
}

function pairedComputersApi(enabled: boolean): PairedComputersApi | null {
  if (!enabled) return null;
  const api: Partial<Pick<CanopyApi, 'pairedComputers'>> | undefined =
    typeof window === 'undefined' ? undefined : window.api;
  return api?.pairedComputers ?? null;
}

export function getPairedComputersApi(): PairedComputersApi | null {
  return pairedComputersApi(isOneWindowEnabled());
}

export function usePairedComputersApi(): PairedComputersApi | null {
  return pairedComputersApi(useOneWindowEnabled());
}
