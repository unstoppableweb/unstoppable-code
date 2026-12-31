'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { DirectControlClient } from '@/lib/remote-control-direct/client';
import type {
  DirectFailureCode,
  DirectState,
} from '@/lib/remote-control-direct/protocol';
import type { DirectSelection } from '@/lib/remote-control-direct/remote-control-mode';
import type { QueuedMessageHeldOn } from '@canopy/ui-shared';
import type * as AppAttachModule from '@/lib/remote-control-direct/app-attach';
import {
  closeDirectComputer,
  forgetDirectSelection,
  readClosedDirectComputers,
  readDirectSelection,
  subscribeDirectSelection,
  writeDirectSelection,
} from '@/lib/remote-control-direct/selection-store';

export interface DirectRemoteControl {
  readonly browser: 'checking' | 'supported' | 'unsupported';
  readonly client: DirectControlClient | null;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  readonly closedComputers: ReadonlySet<string>;
  readonly hostUnsupported: ReadonlySet<string>;
  readonly connectFailure: {
    readonly deviceId: string;
    readonly code: DirectFailureCode;
  } | null;
  readonly select: (selection: DirectSelection | null) => void;
  readonly closeSelected: () => void;
  readonly markHostUnsupported: (deviceId: string) => void;
  readonly reportConnectFailure: (
    deviceId: string,
    code: DirectFailureCode,
  ) => void;
  readonly retry: () => void;
}

export interface DirectRemoteControlAttach extends DirectRemoteControl {
  readonly hold: () => () => void;
}

const NO_DEVICES: ReadonlySet<string> = new Set();
const NONE_CLOSED: readonly string[] = [];
const noClient = (): DirectControlClient | null => null;
const noState = (): DirectState | null => null;
const noSelection = (): DirectSelection | null => null;
const noneClosed = (): readonly string[] => NONE_CLOSED;
const noop = (): void => undefined;
const noSubscription = (): (() => void) => noop;

export const INACTIVE_DIRECT_REMOTE_CONTROL: DirectRemoteControlAttach = {
  browser: 'checking',
  client: null,
  state: null,
  selection: null,
  closedComputers: NO_DEVICES,
  hostUnsupported: NO_DEVICES,
  connectFailure: null,
  select: noop,
  closeSelected: noop,
  markHostUnsupported: noop,
  reportConnectFailure: noop,
  retry: noop,
  hold: () => noop,
};

const DirectRemoteControlContext =
  createContext<DirectRemoteControlAttach | null>(null);

type AppAttach = typeof AppAttachModule;

let appAttachModule: Promise<AppAttach> | null = null;

function loadAppAttach(): Promise<AppAttach> {
  appAttachModule ??= import('@/lib/remote-control-direct/app-attach').catch(
    (error: unknown) => {
      appAttachModule = null;
      throw error;
    },
  );
  return appAttachModule;
}

let scheduledDetach: ReturnType<typeof setTimeout> | null = null;

function scheduleDetach(detach: () => void): void {
  cancelScheduledDetach();
  scheduledDetach = setTimeout(() => {
    scheduledDetach = null;
    detach();
  }, 0);
}

function cancelScheduledDetach(): void {
  if (scheduledDetach === null) return;
  clearTimeout(scheduledDetach);
  scheduledDetach = null;
}

function withClosedComputers(
  state: DirectState | null,
  closed: ReadonlySet<string>,
): DirectState | null {
  if (state === null || closed.size === 0) return state;
  return {
    ...state,
    computers: state.computers.map((computer) =>
      closed.has(computer.deviceId)
        ? { ...computer, paired: 'unpaired' }
        : computer,
    ),
  };
}

export interface DirectRemoteControlProviderProps {
  readonly children: ReactNode;
  readonly enabled: boolean;
  readonly accountKey: string | undefined;
  readonly authGeneration: string | undefined;
}

export function DirectRemoteControlProvider({
  children,
  enabled,
  accountKey,
  authGeneration,
}: DirectRemoteControlProviderProps): JSX.Element {
  const value = useAppDirectRemoteControl({
    enabled,
    accountKey,
    authGeneration,
  });
  return (
    <DirectRemoteControlContext.Provider value={value}>
      {children}
    </DirectRemoteControlContext.Provider>
  );
}

export function useSelectedDirectComputerClient(): DirectRemoteControlAttach {
  return (
    useContext(DirectRemoteControlContext) ?? INACTIVE_DIRECT_REMOTE_CONTROL
  );
}

export function useQueuedHeldOn(): QueuedMessageHeldOn {
  const name = useSelectedDirectComputerClient().selection?.name;
  return useMemo(() => (name ? { hostLabel: name } : {}), [name]);
}

function useAppDirectRemoteControl({
  enabled,
  accountKey,
  authGeneration,
}: Omit<
  DirectRemoteControlProviderProps,
  'children'
>): DirectRemoteControlAttach {
  const available = enabled && accountKey !== undefined;
  const [holders, setHolders] = useState(0);
  const hold = useCallback((): (() => void) => {
    setHolders((count) => count + 1);
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      setHolders((count) => count - 1);
    };
  }, []);

  const readSelection = useCallback(
    (): DirectSelection | null =>
      available && accountKey !== undefined
        ? readDirectSelection(accountKey)
        : null,
    [available, accountKey],
  );
  const selection = useSyncExternalStore(
    subscribeDirectSelection,
    readSelection,
    noSelection,
  );
  const readClosed = useCallback(
    (): readonly string[] =>
      available && accountKey !== undefined
        ? readClosedDirectComputers(accountKey)
        : NONE_CLOSED,
    [available, accountKey],
  );
  const closed = useSyncExternalStore(
    subscribeDirectSelection,
    readClosed,
    noneClosed,
  );
  const closedComputers = useMemo(
    (): ReadonlySet<string> => new Set(closed),
    [closed],
  );
  const active = available && (selection !== null || holders > 0);

  const [browser, setBrowser] =
    useState<DirectRemoteControl['browser']>('checking');
  const [hostUnsupported, setHostUnsupported] =
    useState<ReadonlySet<string>>(NO_DEVICES);
  const [connectFailure, setConnectFailure] =
    useState<DirectRemoteControl['connectFailure']>(null);
  const signInKey = `${accountKey ?? ''}\u0000${authGeneration ?? ''}`;
  const [stateSignInKey, setStateSignInKey] = useState(signInKey);
  if (stateSignInKey !== signInKey) {
    setStateSignInKey(signInKey);
    setHostUnsupported(NO_DEVICES);
    setConnectFailure(null);
  }

  const [attach, setAttach] = useState<AppAttach | null>(null);
  useEffect(() => {
    if (!active || attach !== null) return undefined;
    let cancelled = false;
    void loadAppAttach().then(
      (loaded) => {
        if (!cancelled) setAttach(loaded);
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [active, attach]);

  const subscribeClient = useMemo(
    () =>
      attach === null
        ? noSubscription
        : attach.subscribeDirectRemoteControlClient,
    [attach],
  );
  const readClient = useCallback(
    (): DirectControlClient | null =>
      attach?.getDirectRemoteControlClient() ?? null,
    [attach],
  );
  const client = useSyncExternalStore(subscribeClient, readClient, noClient);
  const subscribeState = useCallback(
    (listener: () => void): (() => void) =>
      client === null ? noop : client.onState(listener),
    [client],
  );
  const readState = useCallback(
    (): DirectState | null => client?.getState() ?? null,
    [client],
  );
  const clientState = useSyncExternalStore(subscribeState, readState, noState);
  const state = useMemo(
    () => withClosedComputers(clientState, closedComputers),
    [clientState, closedComputers],
  );

  useEffect(() => {
    if (!active || attach === null || accountKey === undefined)
      return undefined;
    let cancelled = false;
    cancelScheduledDetach();
    void attach
      .connectDirectRemoteControl({
        accountKey,
        authGeneration: authGeneration ?? accountKey,
      })
      .then(
        (result) => {
          if (cancelled) return;
          if (result.ok) setBrowser('supported');
          else if (result.failure === 'browser_unsupported')
            setBrowser('unsupported');
        },
        () => undefined,
      );
    return (): void => {
      cancelled = true;
      scheduleDetach(attach.detachDirectRemoteControl);
    };
  }, [active, attach, accountKey, authGeneration]);

  const select = useCallback(
    (next: DirectSelection | null): void => {
      if (accountKey === undefined) return;
      setConnectFailure(null);
      writeDirectSelection(accountKey, next);
    },
    [accountKey],
  );
  const closeSelected = useCallback((): void => {
    if (accountKey === undefined || selection === null) return;
    setConnectFailure(null);
    if (clientState?.failure === 'identity_unavailable')
      forgetDirectSelection(accountKey, selection.deviceId);
    else closeDirectComputer(accountKey, selection.deviceId);
  }, [accountKey, clientState, selection]);
  const markHostUnsupported = useCallback((deviceId: string): void => {
    setHostUnsupported((current) =>
      current.has(deviceId) ? current : new Set([...current, deviceId]),
    );
  }, []);
  const reportConnectFailure = useCallback(
    (deviceId: string, code: DirectFailureCode): void =>
      setConnectFailure({ deviceId, code }),
    [],
  );
  const retry = useCallback((): void => {
    setConnectFailure(null);
    setHostUnsupported(NO_DEVICES);
    if (client === null || selection === null || attach === null) return;
    const { deviceId } = selection;
    void client.connect(deviceId).catch((error: unknown) => {
      const code = attach.directFailureCodeOf(error);
      if (code === null || code === 'offline' || code === 'not_paired') return;
      if (code === 'host_unsupported') markHostUnsupported(deviceId);
      else setConnectFailure({ deviceId, code });
    });
  }, [attach, client, selection, markHostUnsupported]);

  return useMemo(
    (): DirectRemoteControlAttach => ({
      browser: active ? browser : 'checking',
      client: active ? client : null,
      state: active ? state : null,
      selection: active ? selection : null,
      closedComputers,
      hostUnsupported,
      connectFailure,
      select,
      closeSelected,
      markHostUnsupported,
      reportConnectFailure,
      retry,
      hold,
    }),
    [
      active,
      browser,
      client,
      state,
      selection,
      closedComputers,
      hostUnsupported,
      connectFailure,
      select,
      closeSelected,
      markHostUnsupported,
      reportConnectFailure,
      retry,
      hold,
    ],
  );
}
