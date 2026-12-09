import { BRAND } from '@canopy/brand/current';
import {
  linuxUpdateCopy,
  PACMAN_UPDATE_COMMAND,
} from '@canopy/desktop-shared/lib/linux-update-copy';
import type { UpdateInfoData } from '@canopy/desktop-shared/types';
import { getCanopyReleaseFlavor } from '../lib/app-identity';
import { availableSystemUpdater } from './linux-system-updater';

export async function pacmanUpdateInfo(
  version: string,
): Promise<UpdateInfoData> {
  const copy = linuxUpdateCopy(BRAND, getCanopyReleaseFlavor());
  const info: UpdateInfoData = {
    version,
    packageManagerUpdate: {
      guidance: copy.pacman?.introduction ?? copy.packageManager,
      command: PACMAN_UPDATE_COMMAND,
    },
  };
  try {
    if ((await availableSystemUpdater()) === 'pamac-manager')
      info.systemUpdater = 'pamac-manager';
  } catch {
    // Pamac is optional. Keep the update offer even when the probe fails.
  }
  return info;
}
