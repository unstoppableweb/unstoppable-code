import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ModelHarness,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { agentPluginFolderIncompatibility } from '@canopy/execution-engine/node/plugins/agent-plugin-compatibility';
import { loadMarketplacesCacheOnly } from './plugin-service';
import { countPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  inspectSelectedAgentPlugin,
  isSelectedAgentMcpAvailable,
  resolveEffectivePluginSelectionRefs,
  cursorSkillSourceDir,
} from './plugin-resolver';

export async function agentModelPluginIncompatibility(
  selections: ChatTabPluginSelections,
  harness: ModelHarness,
  projectId?: string,
): Promise<string | undefined> {
  if ((selections.unresolvedCapabilities?.length ?? 0) > 0)
    return 'Some selected resources have not been installed.';
  if (countPluginSelections(selections) === 0) return undefined;
  try {
    const warnings: string[] = [];
    const refs = await resolveEffectivePluginSelectionRefs(
      selections,
      warnings,
      projectId,
    );
    if (warnings.length || refs.warnings.length)
      return 'Some selected resources could not be checked.';
    for (const ref of refs.skillRefs) {
      const directory = cursorSkillSourceDir(ref);
      if (
        !directory ||
        !(await fs.readFile(path.join(directory, 'SKILL.md'), 'utf8')).trim()
      ) {
        return 'A selected skill is missing or unreadable.';
      }
    }
    for (const ref of refs.mcpServerRefs) {
      if (!(await isSelectedAgentMcpAvailable(ref)))
        return 'A selected MCP server is missing or unavailable.';
    }
    if (!refs.pluginRefs.length) return undefined;
    const catalog = await loadMarketplacesCacheOnly();
    if (!catalog.success || !catalog.data)
      return 'The selected plugins could not be checked.';
    const marketplaces = catalog.data.marketplaces;
    for (const ref of refs.pluginRefs) {
      const plugin = await inspectSelectedAgentPlugin(
        ref,
        marketplaces,
        harness,
      );
      if (!plugin)
        return 'A selected plugin is missing or unavailable for this harness.';
      const incompatible = await agentPluginFolderIncompatibility(
        plugin,
        harness,
      );
      if (incompatible) return incompatible;
    }
    return undefined;
  } catch {
    return 'Some selected resources are missing or could not be read.';
  }
}
