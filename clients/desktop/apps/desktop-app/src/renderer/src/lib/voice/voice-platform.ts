import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { VoiceIsSupportedResponse } from '@canopy/desktop-shared/types';

export function shouldProbeVoiceSupport(
  platform: NodeJS.Platform | undefined,
): boolean {
  if (platform === undefined) {
    return false;
  }
  return isVoiceDictationPlatform(platform);
}

export function showsVoiceAffordance(
  support: VoiceIsSupportedResponse,
): boolean {
  return support.supported || support.code === 'model-missing';
}
