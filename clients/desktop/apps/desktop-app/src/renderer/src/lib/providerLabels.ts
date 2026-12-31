import type {
  AgentProviderType,
  TrackedPlanSource,
} from '@canopy/desktop-shared/types';
import { getModelCatalogProviderLabel } from '@canopy/protocol';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';

export type UiAgentProvider = AgentProviderType;
export type UiTrackedPlanSource = TrackedPlanSource;

export function getProviderLabel(provider: UiAgentProvider): string {
  return getModelCatalogProviderLabel(provider);
}

export function getPlanSourceLabel(source: UiTrackedPlanSource): string {
  switch (source) {
    case 'claude':
    case 'codex':
    case 'cursor':
    case 'antigravity':
    case 'copilot':
    case 'opencode':
    case 'ollama':
      return getModelCatalogProviderLabel(source);
    case 'pipeline':
      return WORKFLOW_ITEM_LABEL;
    case 'imported':
      return 'Imported';
    case 'detected':
      return 'Detected';
  }
}
