'use client';

// ---------------------------------------------------------------------------
// The paired-desktop session value the Plugins, Workflows and rail surfaces
// read. Portal is retired (CAN-5986): there is never a browser Portal
// session, so every consumer reads the constant "no session" value below and
// shows its synced, read-only state. Direct Remote Control reaches a computer
// through `/chat` instead.
// ---------------------------------------------------------------------------

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  RemoteControlConnectionStatus,
  RemoteControlSessionStatus,
} from '@canopy/protocol/remote-control/shell';
import { useBrandOptional } from '@/components/brand-provider';
import { brandBackendBase } from '@/lib/backend-api/brand';

export interface RemoteControlBrowserSessionValue {
  /** Always false: nothing is discovered. */
  loading: boolean;
  /** Always `null`: there is no browser Portal session. */
  sessionId: string | null;
  sessionStatus: RemoteControlSessionStatus | null;
  /** Raw link status. */
  connectionStatus: RemoteControlConnectionStatus;
  /** Debounced status for banners/labels. */
  visibleStatus: RemoteControlConnectionStatus;
  /** True while remote commands must be blocked: always, with no session. */
  commandsDisabled: boolean;
  /** True when a shell-eligible session exists (cached UI may render). */
  shellEligible: boolean;
  /** True => offer pairing. */
  pairable: boolean;
  /** Whether a Portal session could serve this browser: never. */
  remoteControlAvailable: boolean;
  /** Capability flags announced by a paired desktop session; none. */
  sessionCapabilities: Record<string, boolean> | undefined;
  /** The paired desktop's device id; `null` without a session. */
  clientDeviceId: string | null;
  /**
   * Server switch for per-space notification choices (CAN-3615). Absent or
   * false hides the choices.
   */
  spaceNotificationSettingsEnabled?: boolean;
  /** Brand-scoped backend API prefix, e.g. `/api/v1/desktop-app`. */
  apiBasePath: string;
  /** `${apiBasePath}/portal/browser`, the retired Portal route base. */
  browserRemoteControlBasePath: string;
  /** Does nothing: there is no session to re-read. */
  onPaired: () => void;
}

const RemoteControlBrowserSessionContext =
  createContext<RemoteControlBrowserSessionValue | null>(null);

/**
 * Shares one session value with every `useRemoteControlBrowserSession()` consumer
 * beneath it.
 */
export function RemoteControlBrowserSessionProvider({
  value,
  children,
}: {
  value: RemoteControlBrowserSessionValue;
  children: ReactNode;
}): JSX.Element {
  return (
    <RemoteControlBrowserSessionContext.Provider value={value}>
      {children}
    </RemoteControlBrowserSessionContext.Provider>
  );
}

const noop = (): void => undefined;

/** The value with no session, for a brand's API base. */
export function noRemoteControlBrowserSession(
  apiBasePath: string,
): RemoteControlBrowserSessionValue {
  return {
    loading: false,
    sessionId: null,
    sessionStatus: null,
    connectionStatus: 'inactive',
    visibleStatus: 'inactive',
    commandsDisabled: true,
    shellEligible: false,
    pairable: false,
    remoteControlAvailable: false,
    sessionCapabilities: undefined,
    clientDeviceId: null,
    apiBasePath,
    browserRemoteControlBasePath: `${apiBasePath}/portal/browser`,
    onPaired: noop,
  };
}

/** The no-session value for surfaces without a brand base (guests). */
export const NO_REMOTE_CONTROL_SESSION = noRemoteControlBrowserSession('');

const sessionsByBase = new Map<string, RemoteControlBrowserSessionValue>();

export function useRemoteControlBrowserSession(): RemoteControlBrowserSessionValue {
  const shared = useContext(RemoteControlBrowserSessionContext);
  const apiBasePath = brandBackendBase(useBrandOptional());
  if (shared !== null) return shared;
  // One stable value per brand base, so consumers never re-render for it.
  let value = sessionsByBase.get(apiBasePath);
  if (value === undefined) {
    value = noRemoteControlBrowserSession(apiBasePath);
    sessionsByBase.set(apiBasePath, value);
  }
  return value;
}
