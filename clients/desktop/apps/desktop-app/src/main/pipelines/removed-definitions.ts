import * as path from 'node:path';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store-read';
import type {
  ExecutionState,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';

export type DefinitionRemoval = 'undone' | 'deleted';

const removedDefinitions = new Map<string, DefinitionRemoval>();

export function noteDefinitionRemoved(
  definitionId: string,
  removal: DefinitionRemoval,
): void {
  removedDefinitions.set(definitionId, removal);
}

function isStoredDefinitionAbsent(definitionId: string): boolean {
  return inspectStoredPipelineDocument(definitionId).kind === 'absent';
}

export function definitionRemoval(
  definitionId: string,
): DefinitionRemoval | undefined {
  const removal = removedDefinitions.get(definitionId);
  if (removal === undefined) return undefined;
  if (isStoredDefinitionAbsent(definitionId)) return removal;
  removedDefinitions.delete(definitionId);
  return undefined;
}

export function isRemovedSavedDefinition(
  definitionId: string,
  locator: PipelinePreferenceLocator | undefined,
): boolean {
  if (definitionRemoval(definitionId) !== undefined) return true;
  return (
    locator?.type === 'stored' &&
    locator.source === 'user' &&
    locator.value === definitionId &&
    isStoredDefinitionAbsent(definitionId)
  );
}

export function isRunOfRemovedSavedDefinition(
  run: Pick<
    ExecutionState,
    'pipeline_id' | 'pipeline_preference_locator' | 'pipeline_assets'
  >,
): boolean {
  const definitionId = run.pipeline_id;
  if (isRemovedSavedDefinition(definitionId, run.pipeline_preference_locator))
    return true;
  const dataDir = run.pipeline_assets?.pipeline_data_dir;
  return (
    dataDir !== undefined &&
    path.basename(path.dirname(dataDir)) === definitionId &&
    isStoredDefinitionAbsent(definitionId)
  );
}
