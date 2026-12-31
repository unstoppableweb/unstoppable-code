import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  hasAnySelections,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { mcpCapabilityIdentityKey } from '@canopy/protocol/mcp-servers';
import type { SkippedPick } from '@canopy/protocol/skipped-picks';
import { unpreparedReason } from '../canopy-runtime/daemon-turn-capabilities';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { withoutEditorsOwnSkill } from './codex-plugin-state-need';
import { pluginRefKey } from './global-plugin-overlay';
import { skippablePicks, withoutGonePicks } from './gone-picks';
import {
  resolvePlugins,
  resolveTurnCapabilitySources,
  type ResolvePluginsOptions,
  type TurnMcpRoutes,
} from './plugin-resolver';

type Resolved = Awaited<ReturnType<typeof resolvePlugins>>;
type Sources = Awaited<ReturnType<typeof resolveTurnCapabilitySources>>;

export interface ClaudeSessionPluginsOptions extends ResolvePluginsOptions {
  readonly chatSelections?: ChatTabPluginSelections;
}

interface Chat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const STARTS_NOTHING: TurnMcpRoutes['broker'] = {
  registerStdioMcpRoute: ({ routeKey }) =>
    Promise.resolve({
      routeId: routeKey,
      capabilityId: routeKey,
      command: '',
      args: [],
    }),
};

const pluginLabel = (
  pluginName: string,
  own: ChatTabPluginSelections,
): string =>
  own.pluginRefs.some((ref) => ref.pluginName === pluginName)
    ? `The plugin "${pluginName}"`
    : 'A plugin from your defaults or a collection';

function unloadedServerReasons(
  { mcpServers: loaded, mcpCapabilityIdentities }: Resolved,
  { mcpServers = {}, mcpCapabilityIdentities: identities = {} }: Sources,
  own: ChatTabPluginSelections,
): string[] {
  const held = new Set(
    Object.values(mcpCapabilityIdentities ?? {})
      .flat()
      .map(mcpCapabilityIdentityKey),
  );
  return Object.keys(mcpServers).flatMap((name) => {
    if (Object.prototype.hasOwnProperty.call(loaded, name)) return [];
    const missing = (identities[name] ?? []).filter(
      (identity) => !held.has(mcpCapabilityIdentityKey(identity)),
    );
    if (missing.length === 0 && identities[name]?.length) return [];
    const plugin = missing.find((identity) => identity.kind === 'plugin');
    return [
      plugin
        ? `${pluginLabel(plugin.pluginName, own)} has an MCP server that didn't load. Try again, or check the server in MCP Servers.`
        : "An MCP server this chat uses didn't load. Try again, or check the server in MCP Servers.",
    ];
  });
}

function leftOutReasons(
  loaded: Resolved,
  sources: Sources,
  own: ChatTabPluginSelections,
): string[] {
  const { plugins, skills } = sources;
  const kept = new Set(
    (loaded.identifiedSdkPlugins ?? []).map((plugin) =>
      path.resolve(plugin.sourcePath ?? plugin.path),
    ),
  );
  const reasons = plugins
    .filter((plugin) => !kept.has(path.resolve(plugin.path)))
    .map(
      ({ pluginName }) =>
        `${pluginLabel(pluginName, own)} couldn't be copied for this message.`,
    );
  reasons.push(...new Set(unloadedServerReasons(loaded, sources, own)));
  const folder = loaded.skillPluginDir;
  return skills.length > 0 &&
    (folder === null || !kept.has(path.resolve(folder)))
    ? [
        ...reasons,
        "This chat's skills couldn't be copied for this message. The disk may be full.",
      ]
    : reasons;
}

async function usableSources(
  { projectId, worktreeId, chatId }: Chat,
  picked: ChatTabPluginSelections,
  own: ChatTabPluginSelections,
  options: ClaudeSessionPluginsOptions,
): Promise<{ readonly sources: Sources; readonly skipped: SkippedPick[] }> {
  const proxy = getMcpHttpProxyService();
  const sessionId = `picks-check:${randomUUID()}`;
  let found: { readonly sources: Sources; readonly skipped: SkippedPick[] };
  try {
    const preferences = options.preferences ?? (await readPreferencesFile());
    const load = (leaveOut?: ReadonlySet<string>): Promise<Sources> =>
      resolveTurnCapabilitySources(
        picked,
        { projectId, worktreeId },
        'claude',
        own,
        preferences,
        {
          chatId,
          sessionId,
          cwd: options.cwd ?? process.cwd(),
          accountResolution: options.accountResolution ?? 'attended',
          proxy,
          broker: STARTS_NOTHING,
          isRoute: (url) => proxy.isSessionProxyUrl(sessionId, url),
        },
        undefined,
        undefined,
        undefined,
        leaveOut,
      );
    const layers = options.pluginDefaults?.layers;
    found = layers
      ? await withoutGonePicks(load, (gone) =>
          skippablePicks(gone, { place: 'chat', picks: own }, layers),
        )
      : { sources: await load(), skipped: [] };
  } catch (error) {
    logMainProcessWarn("[plugins] Couldn't check a chat's picks", error);
    throw new ChatPluginsUncheckedError([unpreparedReason(error)]);
  } finally {
    proxy.unregisterRoutesForSession(sessionId);
  }
  if (found.sources.unprepared.length > 0)
    throw new ChatPluginsUncheckedError(found.sources.unprepared);
  return found;
}

export async function resolveClaudeSessionPlugins(
  selections: ChatTabPluginSelections,
  projectId: string,
  worktreeId: string,
  chatId: string,
  options: ClaudeSessionPluginsOptions = {},
): Promise<Resolved> {
  const { chatSelections: _chatSelections, ...given } = options;
  void _chatSelections;
  const load = (chosen: ChatTabPluginSelections): Promise<Resolved> =>
    resolvePlugins(chosen, projectId, worktreeId, chatId, given);
  const byApp = given.pluginDefaults?.untouchedAppPlugins;
  const withoutAppPlugins = {
    ...selections,
    pluginRefs: selections.pluginRefs.filter(
      (ref) => !byApp?.has(pluginRefKey(ref)),
    ),
  };
  const picked = withoutEditorsOwnSkill(projectId, withoutAppPlugins);
  if (!hasAnySelections(picked) && !given.packageOverlay)
    return load(selections);

  let loaded: Resolved | undefined;
  try {
    loaded = await load(selections);
  } catch (error) {
    if (error instanceof ChatPluginsUncheckedError) throw error;
    logMainProcessWarn("[plugins] Couldn't load a chat's plugins", error);
  }
  if (loaded?.warnings.length === 0 && !picked.unresolvedCapabilities?.length)
    return loaded;
  const chat = { projectId, worktreeId, chatId };
  const own = normalizePluginSelections(options.chatSelections);
  const { sources, skipped } = await usableSources(chat, picked, own, options);
  const telling = (resolved: Resolved): Resolved =>
    skipped.length > 0 ? { ...resolved, skippedPicks: skipped } : resolved;
  if (loaded && leftOutReasons(loaded, sources, own).length === 0)
    return telling(loaded);
  const again = await load(loaded ? selections : withoutAppPlugins).catch(
    (error: unknown): never => {
      throw error instanceof ChatPluginsUncheckedError
        ? error
        : new ChatPluginsUncheckedError([unpreparedReason(error)]);
    },
  );
  const reasons = leftOutReasons(again, sources, own);
  if (reasons.length > 0) throw new ChatPluginsUncheckedError(reasons);
  return telling(again);
}
