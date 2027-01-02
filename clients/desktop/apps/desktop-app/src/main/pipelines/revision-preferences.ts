import { matchingWorkflowPreferenceIds } from '@canopy/desktop-shared/lib/automation-install';
import {
  loadPipelineModelAliasPreferences,
  loadPipelinePluginCollectionPreferences,
  savePipelineModelAliasPreferences,
  savePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';

export async function copyRevisionPreferences(
  previous: { readonly id: string; readonly content: Pipeline },
  next: { readonly id: string; readonly content: Pipeline },
): Promise<void> {
  const from = {
    type: 'stored' as const,
    source: 'user' as const,
    value: previous.id,
  };
  const to = { ...from, value: next.id };
  const collections = new Set(
    matchingWorkflowPreferenceIds(
      previous.content.plugin_collections,
      next.content.plugin_collections,
    ),
  );
  const aliases = matchingWorkflowPreferenceIds(
    previous.content.model_aliases,
    next.content.model_aliases,
  );
  if (collections.size > 0) {
    const preferences = loadPipelinePluginCollectionPreferences(from, {
      requireReadable: true,
    });
    await savePipelinePluginCollectionPreferences(
      to,
      Object.fromEntries(
        Object.entries(preferences).filter(([id]) => collections.has(id)),
      ),
      'electron_main',
    );
  }
  if (aliases.length > 0) {
    const preferences = loadPipelineModelAliasPreferences(from, {
      requireReadable: true,
    });
    await savePipelineModelAliasPreferences(
      to,
      Object.fromEntries(
        Object.entries(preferences).filter(([id]) => aliases.includes(id)),
      ),
      'electron_main',
      { aliasIds: aliases },
    );
  }
}
