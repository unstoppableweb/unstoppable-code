import type { PreferencesData } from '@canopy/desktop-shared/types';
import { readPreferencesFileDetailed } from '../lib/preferences-store';

export async function readCopilotSelectionPreferences(): Promise<PreferencesData> {
  const read = await readPreferencesFileDetailed();
  if (read.authority !== 'ok' && read.authority !== 'absent')
    throw new Error('Copilot runtime is unavailable.');
  return read.preferences;
}
