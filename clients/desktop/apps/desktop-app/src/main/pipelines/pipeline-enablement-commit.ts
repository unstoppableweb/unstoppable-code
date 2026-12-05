import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExpectedEnablementGeneration } from '@canopy/core-runtime/node/preferences';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  updatePipelineEnabledIfChainUnbroken,
  updatePreferencesFile,
} from '../lib/preferences-store';

const commits = new AsyncLocalStorage<{ committed?: PreferencesData }>();

/**
 * Records an enabled state in the `disabledPipelineIds` preference, for the
 * core enablement port. A caller inside {@link withPipelineEnablementCommit}
 * receives the preferences this write committed.
 */
export async function recordPipelineEnabled(
  definitionId: string,
  enabled: boolean,
): Promise<void> {
  const committed = await updatePreferencesFile((preferences) => {
    const ids = new Set(preferences.disabledPipelineIds);
    if (enabled) ids.delete(definitionId);
    else ids.add(definitionId);
    return { disabledPipelineIds: Array.from(ids) };
  });
  const slot = commits.getStore();
  if (slot) slot.committed = committed;
}

/**
 * Runs a core enablement call and answers with the preferences its write
 * committed, or `undefined` when it wrote nothing, such as a replay.
 */
/**
 * Recovery-safe enablement commit: applies `enabled` only when the preference
 * enablement chain from `expected` is unbroken, preserving older-build and
 * concurrent Disables (CAN-8244 phase 01h3).
 */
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
