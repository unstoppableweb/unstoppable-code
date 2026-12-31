import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

export const REMOTE_CONTROL_DISABLED_TOAST = `${REMOTE_CONTROL_LABEL} is not available.`;

export function requestRemoteControlDialogOpen(): 'opened' | 'unavailable' {
  if (!useRemoteControlStore.getState().state.available) {
    useGitHubStore.getState().addToast(REMOTE_CONTROL_DISABLED_TOAST, 'info');
    return 'unavailable';
  }
  useNavigationStore.getState().openRemoteControlDialog();
  return 'opened';
}

export function openAccountSettingsFromRemoteControl(): void {
  useNavigationStore.getState().closeRemoteControlDialog();
  openCloudAccountSettings();
}
