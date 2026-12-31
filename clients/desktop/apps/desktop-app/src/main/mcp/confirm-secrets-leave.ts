import { BRAND } from '@canopy/brand/current';
import type { BrowserWindow, MessageBoxOptions } from 'electron';

export interface SecretsLeaveRequest {
  readonly serverName: string;
  readonly secretNames: readonly string[];
  readonly destinationOrigin: string;
  readonly tokenEndpointOrigin?: string;
}

export interface SecretsLeaveApproval {
  readonly accountId: string;
  readonly destinationOrigin: string;
  readonly tokenEndpointOrigin?: string;
  readonly secretNames: readonly string[];
}

export interface SecretsLeaveAccount {
  readonly id: string;
  readonly label: string;
}

export interface ConfirmSecretsLeaveDeps {
  readonly mainWindow: () => BrowserWindow | null;
  readonly account: () => Promise<SecretsLeaveAccount | null>;
  readonly showMessageBox: (
    window: BrowserWindow,
    options: MessageBoxOptions,
  ) => Promise<{ response: number }>;
}

const CANCEL = 0;
const SEND = 1;

export async function confirmSecretsLeave(
  request: SecretsLeaveRequest,
  deps: ConfirmSecretsLeaveDeps,
): Promise<SecretsLeaveApproval | null> {
  try {
    const window = deps.mainWindow();
    if (window === null || window.isDestroyed()) return null;
    const account = await deps.account();
    if (account === null) return null;
    const { response } = await deps.showMessageBox(window, {
      type: 'warning',
      buttons: ['Cancel', 'Send to cloud'],
      defaultId: CANCEL,
      cancelId: CANCEL,
      noLink: true,
      title: 'Send secrets to your cloud account?',
      message: `Send ${request.serverName}'s secrets to your cloud account?`,
      detail: [
        'These saved secrets will leave this computer:',
        ...request.secretNames.map((name) => `  • ${name}`),
        '',
        `Cloud account: ${account.label}`,
        `${BRAND.displayName} Cloud keeps them for that account and sends them only to: ${request.destinationOrigin}`,
        ...(request.tokenEndpointOrigin === undefined
          ? []
          : [
              `The OAuth client secret goes only to the login token endpoint: ${request.tokenEndpointOrigin}`,
            ]),
      ].join('\n'),
    });
    return response === SEND
      ? {
          accountId: account.id,
          destinationOrigin: request.destinationOrigin,
          ...(request.tokenEndpointOrigin === undefined
            ? {}
            : { tokenEndpointOrigin: request.tokenEndpointOrigin }),
          secretNames: [...request.secretNames],
        }
      : null;
  } catch {
    return null;
  }
}
