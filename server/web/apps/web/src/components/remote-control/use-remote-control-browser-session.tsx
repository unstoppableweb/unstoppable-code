'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  RemoteControlConnectionStatus,
  RemoteControlSessionStatus,
} from '@canopy/protocol/remote-control/shell';
import { useBrandOptional } from '@/components/brand-provider';
import { brandBackendBase } from '@/lib/backend-api/brand';

export interface RemoteControlBrowserSessionValue {
  loading: boolean;
  sessionId: string | null;
  sessionStatus: RemoteControlSessionStatus | null;
  connectionStatus: RemoteControlConnectionStatus;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  shellEligible: boolean;
  pairable: boolean;
  remoteControlAvailable: boolean;
  sessionCapabilities: Record<string, boolean> | undefined;
  clientDeviceId: string | null;
  spaceNotificationSettingsEnabled?: boolean;
  apiBasePath: string;
  browserRemoteControlBasePath: string;
  onPaired: () => void;
}

const RemoteControlBrowserSessionContext =
  createContext<RemoteControlBrowserSessionValue | null>(null);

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

export const NO_REMOTE_CONTROL_SESSION = noRemoteControlBrowserSession('');

const sessionsByBase = new Map<string, RemoteControlBrowserSessionValue>();

export function useRemoteControlBrowserSession(): RemoteControlBrowserSessionValue {
  const shared = useContext(RemoteControlBrowserSessionContext);
  const apiBasePath = brandBackendBase(useBrandOptional());
  if (shared !== null) return shared;
  let value = sessionsByBase.get(apiBasePath);
  if (value === undefined) {
    value = noRemoteControlBrowserSession(apiBasePath);
    sessionsByBase.set(apiBasePath, value);
  }
  return value;
}
