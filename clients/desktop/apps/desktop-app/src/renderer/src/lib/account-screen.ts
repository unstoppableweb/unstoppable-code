import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

export function openAccountScreen(options?: { title?: string }): void {
  useCloudConnectGateStore.getState().requestConnect(
    {
      title: options?.title ?? 'Log in',
      subtitle: null,
      reauthenticate: true,
    },
    () => {
      window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
    },
  );
}
