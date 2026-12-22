import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  BOT_TRIGGERS_COPY,
  SIGNED_OUT_LINEAR_CONNECTION,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { announceCanopyCloudAccountChanged } from '@/lib/canopyCloudAccountChange';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

/**
 * Log in through the window's shared sign-in gate, the main window's own
 * (CAN-10689). Logged in already (this window read before it happened), it
 * only asks this window to read the account again; the Linear connection is
 * then read fresh for that account, never taken from the log-in's answer.
 */
function requestLinearSignIn(): void {
  useCloudConnectGateStore.getState().requestConnect(
    {
      title: BOT_TRIGGERS_COPY.linear.logInTitle,
      toastMessage: BOT_TRIGGERS_COPY.linear.logInToast,
    },
    () => announceCanopyCloudAccountChanged(),
  );
}

const LOG_IN_LINEAR_CONNECTION: LinearTriggerConnection = {
  ...SIGNED_OUT_LINEAR_CONNECTION,
  signIn: requestLinearSignIn,
};

/**
 * The connection while there is no account to read Linear for. Log in is
 * offered only once the account read says signed out (a guest too) and the
 * client can read Linear after; while it loads, Connect waits.
 */
export function desktopSignedOutLinearConnection(
  client: AccountOrganizationSettingsClient | null,
  accountId: string | null,
): LinearTriggerConnection {
  return client !== null && accountId === ''
    ? LOG_IN_LINEAR_CONNECTION
    : SIGNED_OUT_LINEAR_CONNECTION;
}
