import {
  WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED,
  WORKER_AGENT_TURN_CAPABILITY_DESCRIPTION_MAX,
  WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX,
  WORKER_AGENT_TURN_CAPABILITY_REASON_MAX,
  WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX,
  type WorkerAgentTurnCapabilities,
  type WorkerAgentTurnCapabilitiesRequest,
  type WorkerAgentTurnMcpServer,
} from '@canopy/protocol/canopy-core';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  normalizePluginSelectionTombstones,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { withRequiredPipelineEditorSkill } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  botIdForProjectId,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type {
  SkippedPick,
  SkippedPickPlace,
} from '@canopy/protocol/skipped-picks';
import { PipelinePackageCapabilityOverlaySchema } from '../plugins/package-overlay-schema';
import { readBotTurnPluginSelections } from '../bots/bot-settings';
import type { InstalledItemPolicyOptions } from '../installed-items/installed-item-policy';
import { getBotHomeDirForProjectId } from '../lib/paths';
import { readPreferencesFile } from '../lib/preferences-store';
import { persistedTabProvider } from '../lib/terminal-driven-chat';
import {
  chatNeedsCodexPluginState,
  withoutEditorsOwnSkill,
} from '../plugins/codex-plugin-state-need';
import {
  pluginRefKey,
  resolveEffectiveChatPluginContext,
  type EffectiveChatPluginContext,
} from '../plugins/global-plugin-overlay';
import {
  organizationNeeds,
  skippablePicks,
  withoutGonePicks,
  type GonePick,
} from '../plugins/gone-picks';
import { discoverHomeCapabilities } from '../plugins/home-capabilities';
import {
  resolveTurnCapabilitySources,
  type TurnCapabilitySources,
  type TurnMcpRoutes,
} from '../plugins/plugin-resolver';
import { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import type { DaemonTurnMcpLeases } from './daemon-turn-mcp-servers';

export const NOTHING_TURNED_OFF = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

const STORED_AGENT_READ_MS = 5_000;

const TOO_MANY = 'This chat has too many skills and plugins turned on.';

const refusedAlone = (reason: string): WorkerAgentTurnCapabilities => ({
  skills: [],
  plugins: [],
  unprepared: [reason],
});

export function unpreparedReason(error: unknown): string {
  const known =
    error instanceof Error
      ? /^Skill unavailable \(([a-z-]{1,64})\)/.exec(error.message)?.[1]
      : undefined;
  return known === undefined
    ? WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED
    : `A skill this chat uses isn't available to you here (${known}).`;
}

export async function chosenFor({
  projectId,
  selections,
}: Pick<
  WorkerAgentTurnCapabilitiesRequest,
  'projectId' | 'selections'
>): Promise<ChatTabPluginSelections> {
  const botId = botIdForProjectId(projectId);
  if (botId !== null)
    return normalizePluginSelections(
      selections ??
        (await readBotTurnPluginSelections(botId, await readPreferencesFile())),
    );
  if (projectId !== PIPELINE_EDITOR_PROJECT_ID)
    return normalizePluginSelections(selections);
  return withRequiredPipelineEditorSkill(
    normalizePluginSelections(
      selections ??
        (await readPreferencesFile()).pipelineEditorPluginSelections,
    ),
  );
}

function placeOfChosen({
  projectId,
  selections,
}: Pick<
  WorkerAgentTurnCapabilitiesRequest,
  'projectId' | 'selections'
>): SkippedPickPlace {
  if (selections !== undefined) return 'chat';
  if (botIdForProjectId(projectId) !== null) return 'bot';
  return projectId === PIPELINE_EDITOR_PROJECT_ID
    ? 'workflow-assistant'
    : 'chat';
}

async function codexPolicyFor(
  {
    projectId,
    worktreeId,
    chatId,
    provider,
  }: WorkerAgentTurnCapabilitiesRequest,
  given: EffectiveChatPluginContext,
  firstMessageProvider?: 'claude',
): Promise<InstalledItemPolicyOptions | undefined> {
  const context = {
    ...given,
    selections: withoutEditorsOwnSkill(projectId, given.selections),
  };
  if (
    provider !== 'claude' ||
    chatNeedsCodexPluginState({ harness: provider }, context)
  )
    return undefined;
  const read = await readHostedTurnSettings(
    { projectId, worktreeId, chatId },
    { timeoutMs: STORED_AGENT_READ_MS, askOnce: true },
  );
  if (read.status === 'read' && read.answered.includes('providerType')) {
    const providerType = persistedTabProvider({
      providerType: read.stored.providerType,
      model: read.model ?? undefined,
    });
    if (chatNeedsCodexPluginState({ providerType, harness: provider }, context))
      return undefined;
  } else if (read.status !== 'missing' || firstMessageProvider !== 'claude')
    return undefined;
  return {
    askCodex: context.selections.pluginRefs.length > 0 && 'if-it-answers',
  };
}

export async function capabilitiesForDaemonTurn(
  request: WorkerAgentTurnCapabilitiesRequest,
  signal: AbortSignal,
  mcpLeases?: () => Pick<DaemonTurnMcpLeases, 'open'>,
  namesSkillPlugins = false,
  firstMessageProvider?: 'claude',
  skipsGonePicks = false,
  onUnprepared?: (plugins: readonly string[]) => void,
  skipsLogins = false,
  namesUnreadyPicks = false,
): Promise<WorkerAgentTurnCapabilities> {
  const { projectId, worktreeId, chatId, provider, mcp, automation } = request;
  let sources: TurnCapabilitySources;
  let skippedPicks: SkippedPick[] = [];
  let mcpServers: WorkerAgentTurnMcpServer[] | undefined;
  let neededByOrganization = false;
  try {
    const brought = automation?.packageOverlay;
    const overlay =
      brought === undefined
        ? undefined
        : PipelinePackageCapabilityOverlaySchema.parse(brought);
    const chosen = await chosenFor(request);
    const context = await resolveEffectiveChatPluginContext(
      chosen,
      {
        projectId,
        worktreeId,
        chatId,
        providerType: mcp?.cowork?.harness ?? provider,
        ...(mcp?.attended === false && {
          accountResolution: 'unattended' as const,
        }),
      },
      chatSurfaceUsesGlobalPluginDefaults(projectId)
        ? {
            chatTombstones:
              normalizePluginSelectionTombstones(request.turnedOff) ??
              NOTHING_TURNED_OFF,
            inheritsProjectDefaults: request.inheritsProjectDefaults,
            includeChatTombstones: true,
          }
        : false,
    );
    signal.throwIfAborted();
    const inheritedCwd =
      provider === 'opencode' && isBotProjectId(projectId)
        ? getBotHomeDirForProjectId(projectId)
        : mcp?.cowork?.harness === 'cursor' ||
            mcp?.cowork?.harness === 'copilot' ||
            mcp?.cowork?.harness === 'opencode'
          ? mcp.cwd
          : undefined;
    const inherited = inheritedCwd
      ? await discoverHomeCapabilities({
          cwd: inheritedCwd,
          selections: context.selections,
          ...(context.chatTombstones && {
            tombstones: context.chatTombstones,
          }),
          signal,
        })
      : undefined;
    const policy =
      overlay || mcp?.cowork?.harness
        ? undefined
        : await codexPolicyFor(request, context, firstMessageProvider);
    signal.throwIfAborted();
    const loadLeavingOut = (
      selections: ChatTabPluginSelections,
      routes: TurnMcpRoutes | undefined,
      leaveOut: ReadonlySet<string> | undefined,
      leaves = leaveOut !== undefined || namesUnreadyPicks,
    ): Promise<TurnCapabilitySources> =>
      resolveTurnCapabilitySources(
        selections,
        { projectId, worktreeId },
        provider,
        normalizePluginSelections(request.selections),
        context.preferences,
        ...(routes || inherited || policy || overlay || leaves ? [routes] : []),
        ...(inherited || policy || overlay || leaves
          ? [inherited?.inheritedPluginRefs]
          : []),
        ...(policy || overlay || leaves ? [policy] : []),
        ...(overlay || leaves ? [overlay] : []),
        ...(leaves ? [leaveOut] : []),
        ...(namesUnreadyPicks ? [true] : []),
      );
    const skippable = (gone: readonly GonePick[]): Promise<SkippedPick[]> =>
      skippablePicks(
        gone,
        { place: placeOfChosen(request), picks: chosen },
        context.layers,
        skipsLogins && mcp?.attended === true,
      );
    const load = async (
      selections: ChatTabPluginSelections,
      routes?: TurnMcpRoutes,
    ): Promise<TurnCapabilitySources> => {
      skippedPicks = [];
      if (!skipsGonePicks) return loadLeavingOut(selections, routes, undefined);
      const found = await withoutGonePicks((leaveOut) => {
        signal.throwIfAborted();
        return loadLeavingOut(selections, routes, leaveOut);
      }, skippable);
      skippedPicks = found.skipped;
      return found.sources;
    };
    const resolve = async (
      routes?: TurnMcpRoutes,
    ): Promise<TurnCapabilitySources> => {
      const { selections, untouchedAppPlugins } = context;
      if (provider !== 'claude' || overlay || !untouchedAppPlugins?.size)
        return load(selections, routes);
      const pluginRefs = selections.pluginRefs.filter(
        (ref) => !untouchedAppPlugins.has(pluginRefKey(ref)),
      );
      if (pluginRefs.length === selections.pluginRefs.length)
        return load(selections, routes);
      const all = await load(selections, routes).catch((error: unknown) => {
        if (error instanceof ChatPluginsUncheckedError) throw error;
        return undefined;
      });
      signal.throwIfAborted();
      if (all && all.unprepared.length === 0) return all;
      return load({ ...selections, pluginRefs }, routes);
    };
    if (mcp && mcpLeases) {
      const writes = automation?.sharedConnectionWrites;
      const opened = await mcpLeases().open(
        mcp,
        chatId,
        resolve,
        signal,
        ...(writes ? [writes] : []),
      );
      sources = opened.resolved;
      mcpServers = opened.servers;
    } else sources = await resolve();
    if (namesUnreadyPicks && sources.unready)
      neededByOrganization = await organizationNeeds(
        new Set(sources.unready.flatMap(({ key }) => (key ? [key] : []))),
        context.layers?.organization,
      );
  } catch (error) {
    signal.throwIfAborted();
    return refusedAlone(unpreparedReason(error));
  }
  signal.throwIfAborted();
  const { skills, plugins, unprepared } = sources;
  const unready =
    namesUnreadyPicks && mcpServers !== undefined ? sources.unready : undefined;
  const runsWithoutThem =
    unready !== undefined &&
    unready.length <= WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX &&
    !neededByOrganization;
  if (unprepared.length > 0 && !runsWithoutThem) {
    onUnprepared?.(sources.unpreparedPlugins ?? []);
    return {
      skills: [],
      plugins: [],
      unprepared: unprepared
        .slice(0, WORKER_AGENT_TURN_CAPABILITY_REASONS_MAX)
        .map((reason) =>
          reason.slice(0, WORKER_AGENT_TURN_CAPABILITY_REASON_MAX),
        ),
    };
  }
  if (
    skills.length > WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX ||
    plugins.length > WORKER_AGENT_TURN_CAPABILITY_ITEMS_MAX
  )
    return refusedAlone(TOO_MANY);
  return {
    skills: skills.map(({ plugin, name, sourceDir, ...skill }) => ({
      name,
      sourceDir,
      ...(namesSkillPlugins && plugin && { plugin }),
      description: skill.description.slice(
        0,
        WORKER_AGENT_TURN_CAPABILITY_DESCRIPTION_MAX,
      ),
    })),
    plugins: plugins.map(({ from, ...plugin }) => {
      void from;
      return plugin;
    }),
    ...(mcpServers && { mcpServers }),
    ...(sources.mcpServerMarks && { mcpServerMarks: sources.mcpServerMarks }),
    ...(sources.skippedMcpServers && {
      skippedMcpServers: sources.skippedMcpServers,
    }),
    ...(skippedPicks.length > 0 && { skippedPicks }),
    ...(runsWithoutThem && {
      unreadyPicks: unready.map(({ kind, name, reason, mark }) => ({
        kind,
        name,
        reason,
        ...(mark !== undefined && { mark }),
      })),
    }),
    unprepared: [],
  };
}
