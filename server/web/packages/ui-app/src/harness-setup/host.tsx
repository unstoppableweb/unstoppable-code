'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { AppError } from '@canopy/protocol/app-errors';
import type {
  HarnessCopilotRepair,
  HarnessSignInProvider,
} from '@canopy/protocol/remote-control/harness-setup';
import type { SettingsRowFailure } from '@canopy/ui-shared/components';

export interface HarnessSetupFailure {
  readonly error: string | AppError;
  readonly details?: string;
  readonly repair?: HarnessCopilotRepair;
}

export function harnessRowFailure(
  failure: HarnessSetupFailure | null,
  errorSource: string,
  action?: SettingsRowFailure['action'],
): SettingsRowFailure | null {
  if (failure === null) return null;
  const { error } = failure;
  const details =
    failure.details ??
    (typeof error === 'string'
      ? undefined
      : `${error.code} (${error.referenceId})`);
  return {
    message: typeof error === 'string' ? error : error.copy.title,
    errorSource,
    testId: errorSource,
    ...(details === undefined ? {} : { details }),
    ...(action === undefined ? {} : { action }),
  };
}

export type HarnessSetupFailureMode = 'host-leads' | 'fallback';

export interface HarnessSetupHost {
  failure(
    cause: unknown,
    fallback: string,
    mode: HarnessSetupFailureMode,
  ): HarnessSetupFailure | null;
  reportError(cause: unknown): void;
  renderFailure(props: {
    readonly source: string;
    readonly testId?: string;
    readonly failure: HarnessSetupFailure | null;
    readonly onDismiss?: () => void;
    readonly flush?: boolean;
  }): ReactNode;
  openSignInLink(url: string, link: HarnessSignInLink): void;
  afterConnectionChange?(): Promise<void>;
  renderSignIn(props: {
    readonly provider: HarnessSignInProvider;
    readonly onClose: () => void;
  }): ReactNode;
  readonly appName: string;
  readonly cliName: string;
  readonly wording: HarnessSetupWording;
  readonly computerPlatform?: string;
}

export type HarnessSignInLink = 'cursor' | 'github-device';

const HarnessSetupHostContext = createContext<HarnessSetupHost | null>(null);

export function HarnessSetupHostProvider({
  host,
  children,
}: {
  readonly host: HarnessSetupHost;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <HarnessSetupHostContext.Provider value={host}>
      {children}
    </HarnessSetupHostContext.Provider>
  );
}

export function useHarnessSetupHost(): HarnessSetupHost {
  const host = useContext(HarnessSetupHostContext);
  if (!host)
    throw new Error(
      'Provider rows need a HarnessSetupHostProvider above them.',
    );
  return host;
}

export interface HarnessSetupWording {
  readonly computer: string;
  readonly copilotSignOutNote: string;
  readonly cursorSignInDevice: string;
  readonly cursorAppSignIn: string;
  readonly antigravityOwnCopyFallback?: string;
}

export const THIS_COMPUTER_WORDING: HarnessSetupWording = Object.freeze({
  computer: 'this computer',
  copilotSignOutNote:
    'Disconnect signs out of Copilot on this device. Change account signs out first.',
  cursorSignInDevice: 'this computer',
  cursorAppSignIn: 'this app',
  antigravityOwnCopyFallback: 'agy',
});
