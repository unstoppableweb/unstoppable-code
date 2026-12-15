import type {
  LocalMemoryScopeRequest,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../../lib/preferences-store';
import type { ConsolidationRunOutcome } from './consolidation-state';
import {
  resolveLocalMemoryRunModel,
  type LocalMemoryHelperModel,
} from './helper-model';

/*
 * CAN-9910 O6: consolidation, rebuild and restore run on core-daemon only;
 * main keeps the model the daemon asks its owner for.
 */

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scopeWorkspaceId(
  request: LocalMemoryScopeRequest,
): string | undefined {
  switch (request.scope) {
    case 'user':
    case 'bot':
      return undefined;
    case 'workspace':
      return request.workspaceId;
  }
}

/**
 * The model a manual run or rebuild uses, or the outcome recorded when it
 * cannot run: memory is off, or {@link resolveLocalMemoryRunModel} refuses
 * (the chosen model is unavailable, or the organization policy blocks it
 * for the scope).
 */
async function resolveManualRunModel(
  preferences: PreferencesData,
  request: LocalMemoryScopeRequest,
): Promise<
  { helperModel: LocalMemoryHelperModel } | { refusal: ConsolidationRunOutcome }
> {
  if (!preferences.localMemoryEnabled) {
    return { refusal: { result: 'skipped', reason: 'local-memory-disabled' } };
  }
  return resolveLocalMemoryRunModel(preferences, scopeWorkspaceId(request));
}

/**
 * The model for a run that is about to start, from the preferences saved now.
 * A run waits in the background helper queue, and the user can choose another
 * memory model or turn memory off meanwhile; resolving here keeps saved
 * memory from going to a model the user has since replaced.
 */
export async function resolveQueuedRunModel(
  request: LocalMemoryScopeRequest,
): Promise<
  { helperModel: LocalMemoryHelperModel } | { refusal: ConsolidationRunOutcome }
> {
  let preferences: PreferencesData;
  try {
    preferences = await readPreferencesFile();
  } catch (error) {
    return { refusal: { result: 'failed', reason: failureReason(error) } };
  }
  return resolveManualRunModel(preferences, request);
}
