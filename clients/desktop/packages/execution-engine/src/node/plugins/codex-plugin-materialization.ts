import {
  buildCodexCompatibleCapabilities,
  type CodexCompatibleCapabilitiesInput,
  type CodexPluginMaterializationResult,
} from './codex-plugin-compat';
import { projectCodexPluginWithoutMcpServers } from './codex-plugin-projection';

export type {
  CodexPluginMaterializationPlugin,
  CodexPluginMaterializationResult,
  CodexPluginMaterializationSkill,
  MaterializedCodexPlugin,
} from './codex-plugin-compat';

export interface CodexPluginMaterializationInput extends CodexCompatibleCapabilitiesInput {
  readonly nativeProjectionRoot: string;
}

export function materializeCodexPluginCapabilities(
  request: CodexPluginMaterializationInput,
): CodexPluginMaterializationResult {
  const warnings: string[] = [];
  const selectedPlugins: CodexPluginMaterializationResult['selectedPlugins'] =
    [];

  for (const plugin of request.plugins) {
    if (plugin.provider !== 'codex' || plugin.mode !== 'native') continue;
    const cacheDir = plugin.removeMcpServers
      ? projectCodexPluginWithoutMcpServers({
          sourcePluginPath: plugin.pluginPath,
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          projectionRootDir: request.nativeProjectionRoot,
          warnings,
        })
      : plugin.pluginPath;
    if (cacheDir) {
      selectedPlugins.push({
        pluginName: plugin.pluginName,
        category: plugin.category,
        cacheDir,
      });
    }
  }

  const compatible = buildCodexCompatibleCapabilities(request);
  selectedPlugins.push(...compatible.selectedPlugins);
  warnings.push(...compatible.warnings);

  return { selectedPlugins, warnings };
}
