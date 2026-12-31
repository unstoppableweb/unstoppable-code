import { isLiveArtifactShareDomain } from '@canopy/protocol/shared-artifacts';
import { readSetting } from '@/lib/config/read-setting';

export function liveArtifactShareDomain(): string | null {
  const value = readSetting('CANOPY_LIVE_ARTIFACT_SHARE_DOMAIN');
  return value !== undefined && isLiveArtifactShareDomain(value) ? value : null;
}
