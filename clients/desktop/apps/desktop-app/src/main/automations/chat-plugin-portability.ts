import type {
  ChatPluginPortability,
  ChatPluginSelection,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { PipelinePluginDefault } from '@canopy/execution-engine/types/pipeline';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  loadShareablePluginCatalog,
  matchShareablePluginRef,
  portablePluginRef,
  portableSkillRef,
  type ShareablePluginCatalog,
} from '../plugins/shareable-plugin-resolution';

function selectionKey(selection: ChatPluginSelection): string {
  return selection.kind === 'skill'
    ? `skill:${selection.sourceId}/${selection.skillName}`
    : `plugin:${selection.marketplaceId}/${selection.pluginName}`;
}

function travellingRef(
  selection: ChatPluginSelection,
  catalog: ShareablePluginCatalog,
): PipelinePluginDefault | undefined {
  const ref =
    selection.kind === 'skill'
      ? portableSkillRef(selection, catalog)
      : portablePluginRef(selection, catalog);
  if (ref === undefined) return undefined;
  const match = matchShareablePluginRef(ref, catalog);
  return match.matchState === 'matched' &&
    selectionKey(match.selection) === selectionKey(selection)
    ? ref
    : undefined;
}

export async function chatPluginPortability(
  selections: ChatTabPluginSelections | undefined,
): Promise<ChatPluginPortability | undefined> {
  if (
    selections === undefined ||
    (selections.skillRefs.length === 0 && selections.pluginRefs.length === 0)
  )
    return undefined;
  let catalog: ShareablePluginCatalog;
  try {
    catalog = await loadShareablePluginCatalog();
  } catch (error) {
    logMainProcessWarn('Kept chat plugins local; the catalog failed to load', {
      operation: 'chat-plugin-portability',
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
  const refs = new Map<string, PipelinePluginDefault>();
  const selected: ChatPluginSelection[] = [
    ...selections.skillRefs.map(
      ({ sourceId, skillName }): ChatPluginSelection => ({
        kind: 'skill',
        sourceId,
        skillName,
      }),
    ),
    ...selections.pluginRefs.map(
      ({ marketplaceId, pluginName }): ChatPluginSelection => ({
        kind: 'plugin',
        marketplaceId,
        pluginName,
      }),
    ),
  ];
  for (const selection of selected) {
    const ref = travellingRef(selection, catalog);
    if (ref !== undefined) refs.set(selectionKey(selection), ref);
  }
  return (selection) => refs.get(selectionKey(selection));
}
