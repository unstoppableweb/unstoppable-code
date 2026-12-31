'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { useSettingsHost } from '../host/settings-host';
import { useMessagingThisComputer } from '../messaging/messaging-apps-host';
import type { MessagingThisComputerSetupRefusal } from '../messaging/this-computer-setup';

export type SlackLinkStartRequest =
  | { readonly remoteId: string }
  | { readonly intent: string };

export type SlackLinkStartRefusal =
  | 'unavailable'
  | 'intent_invalid'
  | 'computer_not_paired'
  | 'too_many_attempts'
  | 'failed';

export type SlackLinkStartResult =
  | {
      readonly ok: true;
      readonly authorizeUrl: string;
    }
  | {
      readonly ok: false;
      readonly reason: SlackLinkStartRefusal;
      readonly remoteId?: string;
    };

export interface SlackLinkInlinePorts {
  readonly startLink: (
    request: SlackLinkStartRequest,
  ) => Promise<SlackLinkStartResult>;
  readonly followAuthorizeUrl: (url: string) => void;
  readonly takeConnectIntent: () => string | null;
}

export type SlackConnectThisComputerRefusal =
  | MessagingThisComputerSetupRefusal
  | 'identity_changed'
  | 'too_many_attempts'
  | 'browser_failed';

export type SlackConnectThisComputerResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: SlackConnectThisComputerRefusal };

export interface SlackThisComputerPorts {
  readonly connectThisComputer: () => Promise<SlackConnectThisComputerResult>;
}

export interface SlackLinkInlineHost extends SlackLinkInlinePorts {
  readonly kind: 'inline';
}

export interface SlackThisComputerHost extends SlackThisComputerPorts {
  readonly kind: 'thisComputer';
}

export interface SlackLinkBrowserHost {
  readonly kind: 'browser';
  readonly continueInBrowser: () => void;
}

export type SlackLinkHost =
  | SlackLinkInlineHost
  | SlackThisComputerHost
  | SlackLinkBrowserHost;

export type SlackLinkHostPorts =
  | ({ readonly kind: 'inline' } & SlackLinkInlinePorts)
  | ({ readonly kind: 'thisComputer' } & SlackThisComputerPorts);

const SlackLinkHostContext = createContext<SlackLinkHostPorts | null>(null);

export interface SlackLinkHostProviderProps {
  readonly ports: SlackLinkHostPorts;
  readonly children: ReactNode;
}

export function SlackLinkHostProvider({
  ports,
  children,
}: SlackLinkHostProviderProps): JSX.Element {
  return (
    <SlackLinkHostContext.Provider value={ports}>
      {children}
    </SlackLinkHostContext.Provider>
  );
}

const INTEGRATIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

function useBrowserHandoffHost(): SlackLinkBrowserHost {
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  return useMemo(
    (): SlackLinkBrowserHost => ({
      kind: 'browser',
      continueInBrowser: (): void => {
        navigation.openExternal(`${host.webOrigin()}${INTEGRATIONS_PATH}`);
      },
    }),
    [host, navigation],
  );
}

const UNUSED_HANDOFF: SlackLinkBrowserHost = {
  kind: 'browser',
  continueInBrowser: (): void => undefined,
};

function useProvidedHostHandoff(): SlackLinkBrowserHost {
  return UNUSED_HANDOFF;
}

export function useSlackLinkHost(): SlackLinkHost {
  const provided = useContext(SlackLinkHostContext);
  const useHandoff =
    provided === null ? useBrowserHandoffHost : useProvidedHostHandoff;
  const handoff = useHandoff();
  return provided ?? handoff;
}

export interface SlackThisComputerState {
  readonly deviceId: string | null;
  readonly listening: boolean | null;
  readonly setListening?: (listening: boolean) => Promise<void>;
}

export function useSlackThisComputer(): SlackThisComputerState {
  const computer = useMessagingThisComputer();
  const { setListening } = computer;
  return {
    deviceId: computer.deviceId,
    listening: computer.listening('slack'),
    ...(setListening === undefined
      ? {}
      : {
          setListening: (listening: boolean): Promise<void> =>
            setListening('slack', listening),
        }),
  };
}
