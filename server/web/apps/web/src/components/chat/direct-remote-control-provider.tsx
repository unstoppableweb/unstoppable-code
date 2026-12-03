'use client';

// ---------------------------------------------------------------------------
// The signed-in app's one direct Remote Control attach (CAN-5986).
//
// `SidebarDataProvider` mounts `DirectRemoteControlProvider` on every
// signed-in page. It attaches this tab to the account's connection owner (a
// worker; see `lib/remote-control-direct/connect-direct.ts`) and tracks the
// account's computers and the one this browser chose to control. Pages read
// it with `useSelectedDirectComputerClient()`; `/chat` composes it into its
// session (`use-direct-remote-control.ts`) instead of attaching its own.
//
// - Lazy: the owner's code is imported after first paint, never in a page's
//   first-load JavaScript, and only when the attach is wanted.
// - Wanted means direct Remote Control is on for the account and either this
//   browser stored a selected computer, or a page holds the attach (`/chat`
//   lists the account's computers for pairing). No selected computer and no
//   holder attaches nothing and opens no relay connection.
// - One owner: the attach is per tab and the owner is shared across tabs, as
//   before. Sign-out detaches on every page (`lib/web-signin/sign-out.ts`);
//   another account's attach detaches this one first.
// ---------------------------------------------------------------------------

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
  readDirectSelection,
  subscribeDirectSelection,
  writeDirectSelection,
} from '@/lib/remote-control-direct/selection-store';

export interface DirectRemoteControl {
  readonly browser: 'checking' | 'supported' | 'unsupported';
  readonly client: DirectControlClient | null;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  readonly hostUnsupported: ReadonlySet<string>;
  readonly connectFailure: {
    readonly deviceId: string;
    readonly code: DirectFailureCode;
  } | null;
  /** Choose the computer to control (after pairing or connecting). */
  readonly select: (selection: DirectSelection | null) => void;
  /** Remember that a computer's host is too old for browser controllers. */
  readonly markHostUnsupported: (deviceId: string) => void;
  /** Report a refused session open for the selected computer. */
  readonly reportConnectFailure: (
    deviceId: string,
    code: DirectFailureCode,
  ) => void;
  /** Forget the last refusal and try the selected computer again. */
  readonly retry: () => void;
}

export interface DirectRemoteControlAttach extends DirectRemoteControl {
  /**
   * Keep the attach while no computer is selected (a page that lists the
   * account's computers). Returns the release.
   */
  readonly hold: () => () => void;
}

const NO_DEVICES: ReadonlySet<string> = new Set();
const noClient = (): DirectControlClient | null => null;
const noState = (): DirectState | null => null;
const noSelection = (): DirectSelection | null => null;
const noop = (): void => undefined;
const noSubscription = (): (() => void) => noop;

/** What a page reads with no attach: direct is off, or no provider. */
export const INACTIVE_DIRECT_REMOTE_CONTROL: DirectRemoteControlAttach = {
  browser: 'checking',
  client: null,
  state: null,
  selection: null,
  hostUnsupported: NO_DEVICES,
  connectFailure: null,
  select: noop,
  markHostUnsupported: noop,
  reportConnectFailure: noop,
  retry: noop,
  hold: () => noop,
};

const DirectRemoteControlContext =
  createContext<DirectRemoteControlAttach | null>(null);

type AppAttach = typeof AppAttachModule;

let appAttachModule: Promise<AppAttach> | null = null;

/** The owner's code, loaded once; a failed load is retried next time. */
function loadAppAttach(): Promise<AppAttach> {
  appAttachModule ??= import('@/lib/remote-control-direct/app-attach').catch(
    (error: unknown) => {
      appAttachModule = null;
      throw error;
    },
  );
  return appAttachModule;
}

/**
 * A detach runs on the next task, so a remount that attaches the same account
 * and sign-in right away (a StrictMode double effect, the provider remounting
 * under a new layout) keeps the client and its in-flight calls, such as a link
 * pairing, instead of tearing them down and attaching again. Another
 * account's attach still detaches this one first, at once.
 */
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

export interface DirectRemoteControlProviderProps {
  readonly children: ReactNode;
  /** Direct is on for this signed-in, non-guest, entitled account. */
  readonly enabled: boolean;
  /** The account's external ID: the subject relay tokens are minted for. */
  readonly accountKey: string | undefined;
  /** Changes on every sign-in. */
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

/**
 * The signed-in app's direct Remote Control attach: the owner client, the
 * account's computers, and the computer this browser selected. Outside the
 * provider (a guest shell), or with direct off, it is inactive.
 */
export function useSelectedDirectComputerClient(): DirectRemoteControlAttach {
  return (
    useContext(DirectRemoteControlContext) ?? INACTIVE_DIRECT_REMOTE_CONTROL
  );
}

/**
 * This browser controls the computer a chat runs on, so a queued row that
 * computer holds after a restart can only be sent there (CAN-7947). Its name
 * is this browser's own record of the selected computer.
 */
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
  const active = available && (selection !== null || holders > 0);

  const [browser, setBrowser] =
    useState<DirectRemoteControl['browser']>('checking');
  const [hostUnsupported, setHostUnsupported] =
    useState<ReadonlySet<string>>(NO_DEVICES);
  const [connectFailure, setConnectFailure] =
    useState<DirectRemoteControl['connectFailure']>(null);
  // These lived in `/chat` and reset when it remounted. The provider outlives
  // navigation, so reset them when the account or sign-in changes instead: a
  // refusal reported for one account must not show for the next.
  const signInKey = `${accountKey ?? ''}\u0000${authGeneration ?? ''}`;
  const [stateSignInKey, setStateSignInKey] = useState(signInKey);
  if (stateSignInKey !== signInKey) {
    setStateSignInKey(signInKey);
    setHostUnsupported(NO_DEVICES);
    setConnectFailure(null);
  }

  // The owner's code, loaded the first time the attach is wanted. Effects run
  // after paint, so it never delays the page's first screen.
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

  // The tab's owner client: set by the attach below, cleared by a detach
  // (sign-out, account switch, pagehide) and replaced after a restore.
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
  const state = useSyncExternalStore(subscribeState, readState, noState);

  // Attach to the owner for this account and sign-in while wanted; detach
  // when it no longer is, or on leaving the account.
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
        // The attach runs on every signed-in page: an unexpected rejection
        // leaves the attach 'checking' instead of escaping as unhandled.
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
    // Ask the selected computer again: an updated host now passes the
    // feature gate; a refusal is reported as before.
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
      hostUnsupported,
      connectFailure,
      select,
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
      hostUnsupported,
      connectFailure,
      select,
      markHostUnsupported,
      reportConnectFailure,
      retry,
      hold,
    ],
  );
}
