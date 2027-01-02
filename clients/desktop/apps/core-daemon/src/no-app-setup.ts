import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PLUGIN_CAPABLE_SESSION_MAX_PLUGINS } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  askableShellVariables,
  pickShellVariables,
  TURN_SHELL_VARIABLES,
} from '@canopy/core-runtime/node/agent/host-requests';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import { mayHaveSavedPreferences } from '@canopy/core-runtime/node/preferences';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { normalizePluginSelectionTombstones } from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';
import { readWorkspaceManifest } from '@canopy/core-runtime/node/workspace/read-formats';
import type { WorkerAgentTurnCapabilities } from '@canopy/protocol/canopy-core';
import type { SelectionPluginRef } from '@canopy/protocol/plugins/selections';
import { findClaudePluginSource } from './agent-claude-plugins';
import { effectiveChatPluginSelections } from './catalog-selection';
import { normalizePluginSelections } from './chat-repository-port';
import {
  noAppRefusal,
  type NoAppReaders,
  type NoAppRefusalCode,
} from './no-app-answers';
import type { ServiceLastOwner } from './service-last-owner';

export type LastApp = ServiceLastOwner | { readonly kind: 'started_by_app' };

export interface NoAppShellDeps {
  readonly dataRoot: string;
  readonly lastApp: () => Promise<LastApp>;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly brandEnvPrefixes: readonly string[];
  readonly windows: boolean;
}

export interface NoAppCapabilityDeps {
  readonly dataRoot: string;
  readonly readPreferences: () => Promise<
    { readonly globalPluginSelections?: unknown } | undefined
  >;
  readonly readDisabledPolicy: () => Promise<
    Parameters<typeof findClaudePluginSource>[2]
  >;
}

export function serviceShellRefusal(
  lastApp: LastApp,
): NoAppRefusalCode | undefined {
  switch (lastApp.kind) {
    case 'none':
      return undefined;
    case 'process':
    case 'started_by_app':
      return 'shell_only_in_app';
    case 'unknown':
      return 'shell_unreadable';
  }
}

const holdsText =
  (...names: readonly string[]) =>
  (item: unknown): boolean =>
    isRecord(item) && names.every((name) => typeof item[name] === 'string');
const isText = (item: unknown): boolean => typeof item === 'string';

const SELECTION_LISTS: Readonly<Record<string, (item: unknown) => boolean>> = {
  collectionIds: isText,
  bundleIds: isText,
  skillRefs: holdsText('sourceId', 'skillName'),
  pluginRefs: holdsText('marketplaceId', 'pluginName'),
  mcpServerRefs: holdsText('serverId', 'configId'),
  unresolvedCapabilities: isRecord,
};

function isReadableSelection(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    isRecord(value) &&
    Object.entries(SELECTION_LISTS).every(([name, fits]) => {
      const items = value[name];
      return (
        items === undefined ||
        items === null ||
        (Array.isArray(items) && items.every(fits))
      );
    })
  );
}

const refKey = ({ marketplaceId, pluginName }: SelectionPluginRef): string =>
  JSON.stringify([marketplaceId, pluginName]);

async function readProjectDefaults(
  dataRoot: string,
  projectId: string,
): Promise<{ defaults: unknown; turnedOff: unknown } | undefined> {
  if (
    projectId === '' ||
    projectId === '.' ||
    projectId === '..' ||
    projectId.includes('\\') ||
    basename(projectId) !== projectId
  )
    return undefined;
  const manifest = readWorkspaceManifest(
    await readNodeW5File(
      join(dataRoot, 'workspaces', projectId, 'workspace.json'),
    ),
  );
  return manifest.authority === 'ok'
    ? {
        defaults: manifest.document.defaultPluginSelections,
        turnedOff: manifest.document.disabledGlobalPluginSelections,
      }
    : undefined;
}

async function readShellRefusal({
  dataRoot,
  lastApp,
}: Pick<NoAppShellDeps, 'dataRoot' | 'lastApp'>): Promise<
  NoAppRefusalCode | undefined
> {
  const refusal = serviceShellRefusal(await lastApp());
  if (refusal) return refusal;
  return (await mayHaveSavedPreferences(dataRoot))
    ? 'shell_unreadable'
    : undefined;
}

export function createNoAppShellReader(
  deps: NoAppShellDeps,
): NoAppReaders['shell'] {
  return async ({ mcpVariableNames = [] }) => {
    const refusal = await readShellRefusal(deps);
    if (refusal) return noAppRefusal(refusal);
    const environment = deps.environment();
    const listed = pickShellVariables(
      environment,
      TURN_SHELL_VARIABLES,
      deps.windows,
    );
    const forMcpServers = pickShellVariables(
      environment,
      askableShellVariables(mcpVariableNames, deps.brandEnvPrefixes),
      deps.windows,
    );
    if (listed.unusable.length > 0 || forMcpServers.unusable.length > 0)
      return noAppRefusal('shell_unusable');
    if (
      Object.keys(listed.picked).length === 0 &&
      Object.keys(forMcpServers.picked).length === 0
    )
      return { kind: 'absent' };
    return {
      kind: 'settings',
      settings: {
        variables: listed.picked,
        forMcpServers: forMcpServers.picked,
        unusable: [],
      },
    };
  };
}

export function createNoAppCapabilitiesReader(
  deps: NoAppCapabilityDeps,
): NoAppReaders['capabilities'] {
  return async (work, signal) => {
    const { owner, project, agent, picks, turnedOff } = work;
    if (owner.kind === 'organization')
      return noAppRefusal('capabilities_unreadable');
    const preferences = await deps.readPreferences();
    const saved = project
      ? await readProjectDefaults(deps.dataRoot, project.projectId)
      : { defaults: undefined, turnedOff: undefined };
    if (!preferences || !saved) return noAppRefusal('capabilities_unreadable');
    const global = preferences.globalPluginSelections;
    const inherited =
      work.inheritsProjectDefaults === false ? undefined : saved.defaults;
    if (
      ![picks, turnedOff, global, inherited, saved.turnedOff].every(
        isReadableSelection,
      )
    )
      return noAppRefusal('capabilities_unreadable');
    const local = normalizePluginSelections(picks);
    const wanted = effectiveChatPluginSelections({
      local,
      projectDefaults: normalizePluginSelections(inherited),
      global: normalizePluginSelections(global),
      projectTombstones: normalizePluginSelectionTombstones(saved.turnedOff),
      chatTombstones: normalizePluginSelectionTombstones(turnedOff),
    });
    const picked = local.pluginRefs;
    const known = new Set(picked.map(refKey));
    if (
      picked.some((ref) => ref.owner !== undefined) ||
      wanted.pluginRefs.some((ref) => !known.has(refKey(ref))) ||
      [local, wanted]
        .flatMap((each) => [
          each.collectionIds,
          each.skillRefs,
          each.mcpServerRefs ?? [],
          each.unresolvedCapabilities ?? [],
        ])
        .some((items) => items.length > 0)
    )
      return noAppRefusal('capabilities_unsupported');
    if (picked.length === 0) return { kind: 'absent' };
    if (
      agent !== 'claude' ||
      picked.length > PLUGIN_CAPABLE_SESSION_MAX_PLUGINS
    )
      return noAppRefusal('capabilities_unsupported');
    const [catalog, policy] = await Promise.all([
      readDaemonPluginsCache(deps.dataRoot),
      deps.readDisabledPolicy(),
    ]);
    if (catalog.state !== 'valid' || policy.claudePluginSettingsUnreadable)
      return noAppRefusal('capabilities_unreadable');
    const plugins: WorkerAgentTurnCapabilities['plugins'] = [];
    for (const ref of picked) {
      signal.throwIfAborted();
      const path = await findClaudePluginSource(ref, catalog.cache, policy);
      if (path === undefined) return noAppRefusal('capabilities_unsupported');
      plugins.push({
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
        path,
        provider: 'claude',
        mode: 'native',
        category: '',
      });
    }
    return { kind: 'settings', settings: { skills: [], plugins } };
  };
}

const isMissing = (error: unknown): boolean =>
  isRecord(error) && error.code === 'ENOENT';

export async function readSavedPluginDefaults(
  dataRoot: string,
): ReturnType<NoAppCapabilityDeps['readPreferences']> {
  const raw = await readFile(join(dataRoot, 'preferences.json'), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    },
  );
  if (raw !== undefined) return readDesktopPreferencesRecord(raw) ?? undefined;
  return (await mayHaveSavedPreferences(dataRoot)) ? undefined : {};
}
