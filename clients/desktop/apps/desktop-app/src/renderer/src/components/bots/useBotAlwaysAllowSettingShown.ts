import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

export function useBotAlwaysAllowSettingShown(): boolean {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  return botsEnabled && window.api.remoteControl.getContext().mode === 'local';
}
