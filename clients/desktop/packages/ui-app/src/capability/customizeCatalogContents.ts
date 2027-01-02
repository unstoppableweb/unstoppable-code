import { marketplaceTitleCase } from '@canopy/ui-shared';
import { ROOT_APP_CONTENTS_ROW } from '@canopy/ui-shared/lib';
import type {
  PluginContentsRow,
  PluginDetailFacetSlot,
} from '@canopy/ui-shared/components';
import {
  parsePluginManifestPreviewMcpServer,
  type PluginDetails,
  type PluginManifestPreview,
  type PluginManifestPreviewMcpServer,
} from '@canopy/protocol/plugins';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';

function memberKey(type: string, name: string): string {
  return `${type.toLowerCase()}:${name}`;
}

function rowKey(
  type: string,
  ...member:
    | readonly ['file', string]
    | readonly ['file', string, PluginDetailFacetSlot['kind']]
    | readonly ['unfiled', PluginDetailFacetSlot['kind'] | null, number]
    | readonly ['name', string]
    | readonly [
        'hook',
        event: string,
        matcher: string,
        hookType: string,
        command: string,
        async: boolean,
      ]
): string {
  return `${type.toLowerCase()}:${JSON.stringify(member)}`;
}

function skillTitle(name: string): string {
  return marketplaceTitleCase(name).toLowerCase();
}

interface CatalogScan {
  readonly details: PluginDetails;
  readonly facet?: PluginDetailFacetSlot;
}

function catalogScans(
  scanned: PluginDetails | readonly PluginDetailFacetSlot[] | null | undefined,
): readonly CatalogScan[] {
  if (!scanned) return [];
  if ('skills' in scanned) return [{ details: scanned }];
  return scanned.flatMap((facet) =>
    facet.facet.details ? [{ details: facet.facet.details, facet }] : [],
  );
}

export function customizeCatalogContents(
  entry: UnifiedPluginEntry,
  preview?: PluginManifestPreview,
  scanned?: PluginDetails | readonly PluginDetailFacetSlot[] | null,
): PluginContentsRow[] {
  const scans = catalogScans(scanned);
  const sources = [
    entry,
    ...(entry.marketplaceListings ?? []).filter(
      (listing) =>
        listing.state === 'installed' || listing.state === 'needs-auth',
    ),
  ];
  const rows = new Map<string, PluginContentsRow>();
  const exactNames = new Map<string, string>();
  const scannedByName = new Map<string, string[]>();
  const rowVersion = new Map<string, PluginDetailFacetSlot['kind'] | null>();
  const unfiledByName = new Map<string, string>();
  const addScanned = (
    scan: CatalogScan,
    type: string,
    componentType: 'skill' | 'command' | 'agent' | 'app',
    members: readonly { name: string; description: string; file: string }[],
  ): void => {
    const version = scan.facet?.kind ?? null;
    members.forEach((member, index) => {
      const byName = memberKey(type, member.name);
      const sameName = scannedByName.get(byName);
      let key: string;
      if (member.file) {
        const shared = rowKey(type, 'file', member.file);
        const listed = exactNames.get(shared);
        key =
          version !== null &&
          listed !== undefined &&
          listed !== member.name &&
          rowVersion.get(shared) !== version
            ? rowKey(type, 'file', member.file, version)
            : shared;
      } else {
        const earlier = unfiledByName.get(byName);
        key =
          earlier !== undefined && rowVersion.get(earlier) !== version
            ? earlier
            : rowKey(type, 'unfiled', version, index);
        if (earlier === undefined) unfiledByName.set(byName, key);
      }
      if (rows.has(key)) return;
      const text = member.description.trim();
      rows.set(key, {
        key,
        type,
        name: member.name,
        replayBlockName: true,
        ...(text ? { description: text } : {}),
        ...(member.file
          ? {
              component: {
                componentType,
                file: member.file,
                ...(scan.facet ? { facet: scan.facet } : {}),
              },
            }
          : {}),
      });
      exactNames.set(key, member.name);
      rowVersion.set(key, version);
      if (sameName) sameName.push(key);
      else scannedByName.set(byName, [key]);
    });
  };
  for (const scan of scans) {
    const { details } = scan;
    addScanned(
      scan,
      'Skill',
      'skill',
      details.skills.map((skill) => ({
        ...skill,
        file: skill.path ? `${skill.path}/SKILL.md` : 'SKILL.md',
      })),
    );
    addScanned(
      scan,
      'Command',
      'command',
      details.commands.map((command) => ({
        ...command,
        file: command.filePath,
      })),
    );
    addScanned(
      scan,
      'Agent',
      'agent',
      details.agents.map((agent) => ({ ...agent, file: agent.filePath })),
    );
    addScanned(
      scan,
      'App',
      'app',
      (details.apps ?? []).map((app) => ({ ...app, file: app.filePath })),
    );
  }
  const addNamed = (type: string, name: string, label = name): void => {
    const byName = memberKey(type, name);
    const matches = scannedByName.get(byName) ?? [];
    if (matches.length > 1) return;
    const key = matches[0] ?? rowKey(type, 'name', name);
    const row = rows.get(key);
    if (!row) {
      rows.set(key, { key, type, name: label, replayBlockName: true });
      exactNames.set(key, name);
    } else if (row.name === name && label !== name) {
      rows.set(key, { ...row, name: label });
    }
  };
  const rawSkills = new Set([
    ...scans.flatMap(({ details }) => details.skills.map(({ name }) => name)),
    ...(preview?.skills ?? []),
  ]);
  const skillByTitle = new Map<string, string | null>();
  for (const name of rawSkills) {
    const title = skillTitle(name);
    skillByTitle.set(title, skillByTitle.has(title) ? null : name);
  }
  for (const source of sources) {
    for (const name of source.bundledSkillNames ?? []) {
      const title = skillTitle(name);
      const raw = skillByTitle.get(title);
      if (raw === null) continue;
      if (raw !== undefined) {
        addNamed('Skill', raw, name);
        continue;
      }
      const key = `skill-title:${title}`;
      if (!rows.has(key))
        rows.set(key, { key, type: 'Skill', name, replayBlockName: true });
    }
    for (const server of source.bundledServers ?? []) {
      const key = `mcp:${server.key}`;
      if (!rows.has(key))
        rows.set(key, {
          key,
          type: 'MCP server',
          name: server.name,
          replayBlockName: true,
        });
    }
  }
  let scannedHooks = false;
  for (const { details } of scans) {
    for (const hook of details.hooks) {
      scannedHooks = true;
      const key = rowKey(
        'Hook',
        'hook',
        hook.event,
        hook.matcher ?? '',
        hook.hookType,
        hook.command ?? '',
        hook.async === true,
      );
      if (!rows.has(key))
        rows.set(key, {
          key,
          type: 'Hook',
          name: hook.event,
          description: [
            hook.matcher,
            hook.hookType,
            hook.async === true ? 'async' : undefined,
          ]
            .filter(Boolean)
            .join(' · '),
          replayBlockName: true,
        });
    }
    for (const mod of details.mods ?? []) {
      const key = `mod:${JSON.stringify([mod.hooksFile, mod.module])}`;
      if (!rows.has(key))
        rows.set(key, {
          key,
          type: 'Mod',
          name: mod.module,
          description: mod.hooksFile,
          replayBlockName: true,
        });
    }
    for (const server of details.lspServers) {
      const commandLine = [server.command, ...(server.args ?? [])].join(' ');
      const key = `lsp:${JSON.stringify([server.name, server.command, server.args ?? []])}`;
      if (!rows.has(key))
        rows.set(key, {
          key,
          type: 'LSP server',
          name: server.name,
          description: [commandLine, server.languages?.join(', ')]
            .filter(Boolean)
            .join(' · '),
          replayBlockName: true,
        });
    }
  }
  if (preview?.rootApp || scans.some(({ details }) => details.rootApp))
    rows.set('app:config', { key: 'app:config', ...ROOT_APP_CONTENTS_ROW });
  if (preview) {
    for (const name of preview.skills) addNamed('Skill', name);
    for (const name of preview.commands) addNamed('Command', name);
    for (const name of preview.agents) addNamed('Agent', name);
    for (const name of preview.apps ?? []) addNamed('App', name);
    if (preview.hooks && !scannedHooks)
      rows.set('hook:Hooks', {
        key: 'hook:Hooks',
        type: 'Hook',
        name: 'Hooks',
        replayBlockName: true,
      });
    const scannedMods = new Set(
      scans.flatMap(({ details }) =>
        (details.mods ?? []).map(({ module }) => module),
      ),
    );
    const scannedLsp = new Set(
      scans.flatMap(({ details }) =>
        details.lspServers.map(({ name }) => name),
      ),
    );
    for (const name of preview.mods ?? [])
      if (!scannedMods.has(name))
        rows.set(`mod:name:${name}`, {
          key: `mod:name:${name}`,
          type: 'Mod',
          name,
          replayBlockName: true,
        });
    for (const name of preview.lspServers ?? [])
      if (!scannedLsp.has(name))
        rows.set(`lsp:name:${name}`, {
          key: `lsp:name:${name}`,
          type: 'LSP server',
          name,
          replayBlockName: true,
        });
  }
  mergeCatalogMcpRows(rows, scans, preview);
  return [...rows.values()].map((row) => {
    if (row.description) return row;
    const name = exactNames.get(row.key);
    if (name === undefined) return row;
    const byName = memberKey(row.type, name);
    if ((scannedByName.get(byName)?.length ?? 1) > 1) return row;
    const text = preview?.descriptions?.[byName];
    return text ? { ...row, description: text } : row;
  });
}

function mergeCatalogMcpRows(
  rows: Map<string, PluginContentsRow>,
  scans: readonly CatalogScan[],
  preview: PluginManifestPreview | undefined,
): void {
  const names = new Set([
    ...scans.flatMap(({ details }) =>
      details.mcpServers.map((server) => server.name),
    ),
    ...(preview?.mcpServerNames ?? []),
  ]);
  const lastByName = (
    servers: readonly { readonly name: string }[],
  ): Map<string, PluginManifestPreviewMcpServer | null> => {
    const byName = new Map<string, PluginManifestPreviewMcpServer | null>();
    for (const server of servers)
      byName.set(server.name, parsePluginManifestPreviewMcpServer(server));
    return byName;
  };
  const fromScans = scans.map(({ details }) => lastByName(details.mcpServers));
  const fromPreview = lastByName(preview?.mcpServerEndpoints ?? []);
  const endpoints = new Map<string, PluginManifestPreviewMcpServer>();
  for (const name of names) {
    const fromScan = fromScans.find((byName) => byName.has(name));
    const endpoint = fromScan ? fromScan.get(name) : fromPreview.get(name);
    if (endpoint) endpoints.set(name, endpoint);
  }
  const byLowercase = new Map<string, string | null>();
  for (const name of names) {
    const lower = name.toLowerCase();
    byLowercase.set(lower, byLowercase.has(lower) ? null : name);
  }
  const mcpRows = [...rows.values()].filter((row) => row.type === 'MCP server');
  const remaining = new Set(names);
  const fill = (row: PluginContentsRow, name: string): void => {
    remaining.delete(name);
    const endpoint = endpoints.get(name);
    if (endpoint) rows.set(row.key, { ...row, endpoint });
  };
  const keyName = (row: PluginContentsRow): string =>
    row.key.slice('mcp:'.length);
  for (const row of mcpRows) {
    const name = keyName(row);
    if (names.has(name)) fill(row, name);
  }
  for (const row of mcpRows) {
    const key = keyName(row);
    if (names.has(key)) continue;
    const name =
      byLowercase.get(key.toLowerCase()) ??
      (names.has(row.name)
        ? row.name
        : byLowercase.get(row.name.toLowerCase()));
    if (name && remaining.has(name)) fill(row, name);
  }
  for (const name of remaining) {
    const key = `mcp:${name}`;
    const endpoint = endpoints.get(name);
    rows.set(key, {
      key,
      type: 'MCP server',
      name,
      replayBlockName: true,
      ...(endpoint ? { endpoint } : {}),
    });
  }
  if (preview?.mcpServers && names.size === 0 && mcpRows.length === 0)
    rows.set('mcp:summary', {
      key: 'mcp:summary',
      type: 'MCP server',
      name: 'MCP servers',
    });
}
