import {
  readChatLearningPreferences,
  readLatestSavedMemorySetting,
} from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { getDataDir } from './paths';
import { readHostAuthority } from './preference-host-authority';

export async function canopyMemoryEnabled(
  served: Pick<PreferencesData, 'localMemoryEnabled'>,
): Promise<boolean> {
  if (served.localMemoryEnabled !== true) return false;
  const dataRoot = getDataDir();
  const saved = await readLatestSavedMemorySetting(dataRoot);
  if (saved !== null)
    return saved || readHostAuthority()?.kind !== 'unconfirmed';
  return (await readChatLearningPreferences(dataRoot)).localMemoryEnabled;
}
