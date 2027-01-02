import type {
  ChatTabPluginSelections,
  ChatUpdatePluginsRequest,
} from '@canopy/desktop-shared/types';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { readProjectPluginDefaults } from '../lib/workspace-persistence';
import { pluginDefaultsWorkspaceId } from './plugin-defaults-revision';

export async function projectDefaultsChangedSince(
  req: Pick<
    ChatUpdatePluginsRequest,
    'projectId' | 'worktreeId' | 'basedOnProjectDefaults'
  >,
): Promise<ChatTabPluginSelections | null> {
  if (req.basedOnProjectDefaults === undefined) return null;
  const stored = normalizePluginSelections(
    (await readProjectPluginDefaults(pluginDefaultsWorkspaceId(req)))
      .defaultPluginSelections,
  );
  return pluginSelectionsEqual(
    normalizePluginSelections(req.basedOnProjectDefaults ?? undefined),
    stored,
  )
    ? null
    : stored;
}
