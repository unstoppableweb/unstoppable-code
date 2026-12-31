import {
  readChatLearningPreferences,
  readLatestSavedMemorySetting,
} from '@canopy/core-runtime/node/memory/transcript-learning/gate';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { buildLocalMemoryPromptNudge } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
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

export async function canopyMemoryPromptNudge(
  served: boolean,
  privateMemory?: boolean,
): Promise<string | undefined> {
  return buildLocalMemoryPromptNudge(
    await canopyMemoryEnabled({ localMemoryEnabled: served }),
    privateMemory,
  );
}
