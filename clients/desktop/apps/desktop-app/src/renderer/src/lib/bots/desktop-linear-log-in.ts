import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  BOT_TRIGGERS_COPY,
  SIGNED_OUT_LINEAR_CONNECTION,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { announceCanopyCloudAccountChanged } from '@/lib/canopyCloudAccountChange';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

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

export function desktopSignedOutLinearConnection(
  client: AccountOrganizationSettingsClient | null,
  accountId: string | null,
): LinearTriggerConnection {
  return client !== null && accountId === ''
    ? LOG_IN_LINEAR_CONNECTION
    : SIGNED_OUT_LINEAR_CONNECTION;
}
