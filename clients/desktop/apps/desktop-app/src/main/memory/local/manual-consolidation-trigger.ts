import type {
  LocalMemoryScopeRequest,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { canopyMemoryEnabled } from '../../lib/canopy-memory-setting';
import { readPreferencesFile } from '../../lib/preferences-store';
import type { ConsolidationRunOutcome } from './consolidation-state';
import {
  resolveLocalMemoryRunModel,
  type LocalMemoryHelperModel,
} from './helper-model';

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

async function resolveManualRunModel(
  preferences: PreferencesData,
  request: LocalMemoryScopeRequest,
): Promise<
  { helperModel: LocalMemoryHelperModel } | { refusal: ConsolidationRunOutcome }
> {
  if (!(await canopyMemoryEnabled(preferences))) {
    return { refusal: { result: 'skipped', reason: 'local-memory-disabled' } };
  }
  return resolveLocalMemoryRunModel(preferences, scopeWorkspaceId(request));
}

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
