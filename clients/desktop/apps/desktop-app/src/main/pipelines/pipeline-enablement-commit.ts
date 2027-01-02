import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExpectedEnablementGeneration } from '@canopy/core-runtime/node/preferences';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  updatePipelineEnabledIfChainUnbroken,
  updatePreferencesFile,
} from '../lib/preferences-store';

const commits = new AsyncLocalStorage<{ committed?: PreferencesData }>();

export async function recordPipelineEnabledIfUnbroken(
  definitionId: string,
  enabled: boolean,
  expected: ExpectedEnablementGeneration,
): Promise<{ readonly applied: boolean; readonly currentEnabled: boolean }> {
  const result = await updatePipelineEnabledIfChainUnbroken(
    definitionId,
    enabled,
    expected,
  );
  if (result.applied && result.committed) {
    const slot = commits.getStore();
    if (slot) slot.committed = result.committed;
  }
  return {
    applied: result.applied,
    currentEnabled: result.currentEnabled,
  };
}

export async function withPipelineEnablementCommit(
  run: () => Promise<void>,
): Promise<PreferencesData | undefined> {
  const slot: { committed?: PreferencesData } = {};
  await commits.run(slot, run);
  return slot.committed;
}

const routedCommits = new Map<string, PreferencesData>();
const ROUTED_COMMITS_MAX = 64;

export async function recordRoutedPipelineEnabled(
  ownerKey: string | undefined,
  definitionId: string,
  enabled: boolean,
): Promise<void> {
  const committed = await updatePreferencesFile((preferences) => {
    const ids = new Set(preferences.disabledPipelineIds);
    if (enabled) ids.delete(definitionId);
    else ids.add(definitionId);
    return { disabledPipelineIds: Array.from(ids) };
  });
  if (ownerKey === undefined) return;
  routedCommits.delete(ownerKey);
  routedCommits.set(ownerKey, committed);
  for (const key of routedCommits.keys()) {
    if (routedCommits.size <= ROUTED_COMMITS_MAX) break;
    routedCommits.delete(key);
  }
}

export function adoptRoutedPipelineEnablement(ownerKey: string): void {
  const committed = routedCommits.get(ownerKey);
  routedCommits.delete(ownerKey);
  const slot = commits.getStore();
  if (slot && committed) slot.committed = committed;
}
