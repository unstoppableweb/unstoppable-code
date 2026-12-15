import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

/**
 * Opens the shared account screen (CAN-10018) from an entry point that is
 * not a contextual prompt: the account menu, Settings, onboarding, hosted
 * settings recovery, shared links. It always opens, including over a
 * connected account (switching accounts, a login that ended, or replacing a
 * saved API key), and resumes only if the person logs in: the account change
 * is announced so the opening surface reloads. Closing it changes nothing.
 */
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
