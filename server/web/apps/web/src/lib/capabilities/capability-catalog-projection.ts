import {
  buildPluginMemberCodexNames,
  isPluginMemberInventory,
} from '@canopy/plugin-interop';

export interface CapabilityCatalogProjection {
  claude: boolean;
  codex: boolean;
  commandNames: Record<string, string>;
  agentNames: Record<string, string>;
}

function isNameMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((name) => typeof name === 'string')
  );
}

export function isCapabilityCatalogProjection(
  value: unknown,
): value is CapabilityCatalogProjection {
  return (
    typeof value === 'object' &&
    value !== null &&
    'claude' in value &&
    typeof value.claude === 'boolean' &&
    'codex' in value &&
    typeof value.codex === 'boolean' &&
    'commandNames' in value &&
    isNameMap(value.commandNames) &&
    'agentNames' in value &&
    isNameMap(value.agentNames)
  );
}

export function buildCapabilityCatalogProjection(
  inventory: unknown,
  claudeManifest: unknown,
  codexManifest: unknown,
): CapabilityCatalogProjection {
  const paths = new Set<string>();
  if (Array.isArray(codexManifest)) {
    for (const entry of codexManifest) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        'path' in entry &&
        typeof entry.path === 'string'
      )
        paths.add(entry.path);
    }
  }
  const names = isPluginMemberInventory(inventory)
    ? buildPluginMemberCodexNames(inventory)
    : {
        commandNames: new Map<string, string>(),
        agentNames: new Map<string, string>(),
      };
  const retained = (
    entries: ReadonlyMap<string, string>,
  ): Record<string, string> =>
    Object.fromEntries(
      [...entries].filter(([, name]) => paths.has(`skills/${name}/SKILL.md`)),
    );
  return {
    claude: claudeManifest != null,
    codex: codexManifest != null,
    commandNames: retained(names.commandNames),
    agentNames: retained(names.agentNames),
  };
}
