import { isDeepStrictEqual } from 'node:util';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';

export function committedSelectionsStillStored(
  stored: ChatTabPluginSelections | undefined,
  committed: ChatTabPluginSelections | undefined,
): boolean {
  return isDeepStrictEqual(
    normalizePluginSelections(stored),
    normalizePluginSelections(committed),
  );
}
