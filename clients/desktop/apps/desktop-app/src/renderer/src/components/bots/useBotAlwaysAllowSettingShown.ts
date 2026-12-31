import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/**
 * Whether this window can read and change the Always allow Bot changes
 * switch (CAN-9953): Bots are on, and the window controls this computer. A
 * Remote Control window has its host's Labs choices, but the switch's
 * channels are blocked there. Settings › Permissions and Settings search
 * both ask here.
 */
export function useBotAlwaysAllowSettingShown(): boolean {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return botsEnabled && window.api.remoteControl.getContext().mode === 'local';
}
