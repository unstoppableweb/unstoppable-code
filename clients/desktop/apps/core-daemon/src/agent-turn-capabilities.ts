import { createHash, randomUUID } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  canopyCancelledError,
  CanopyOperationError,
} from '@canopy/core-runtime';
import {
  CHAT_PLUGIN_TURN_SKILLS_DIR,
  type ChatPluginStore,
  type TurnSkillCopyFault,
} from '@canopy/core-runtime/node/catalog/chat-plugins/chat-plugin-store';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  WORKER_AGENT_TURN_CAPABILITY_REASON_MAX,
  type CoreAgentPluginSelections,
  type CoreChatAutomationGrants,
  type WorkerAgentDelegateItems,
  type WorkerAgentTurnCapabilities,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { installedItemKey } from '@canopy/protocol/installed-items';
import { chatInheritsProjectDefaults } from '@canopy/protocol/plugins/selections';
import { isOwnPick, type SkippedPick } from '@canopy/protocol/skipped-picks';
import { fileURLToPath } from 'node:url';
import type {
  claudeTurnMcpServers as ClaudeServers,
  codexTurnMcpServers as CodexServers,
  CodexTurnCapabilityRoots,
} from './agent-host-in-process';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import { isCoworkRoot } from './chat-turn-instructions';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import { automationGrantsIn } from './bot-automation-grants';
import {
  startsAsTyped,
  type DaemonTurnStarter,
  turnRunsSchedule,
  turnSentBySchedule,
  turnMayMissPicks,
  turnRunsWithoutPerson,
  type createDaemonTurnStartedByReader,
  type DaemonAutomationGrantsReader,
} from './chat-turn-starter';
import {
  refusedWithUnreadyPicks,
  SERVICE_TURN_CAPABILITIES_UNREADABLE,
  SERVICE_TURN_CAPABILITIES_UNSUPPORTED,
  type DaemonTurnCapabilitiesRequest,
} from './agent-interface-requests';
import { answeredWithoutApp, noAppRefusal } from './no-app-answers';
import {
  createNoAppCapabilitiesReader,
  readSavedPluginDefaults,
} from './no-app-setup';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type {
  DaemonTurnMcp,
  DaemonTurnMcpLease,
  DaemonTurnMcpLeases,
} from './agent-turn-mcp-leases';
import type { PersistedChatTab } from './chat-host-ports';
import {
  agentItemsDigest,
  agentItemsNotLoaded,
  splitAgentItems,
  type AgentItems,
  type AgentItemsRequest,
  type AskAgentItems,
} from './delegate-agent-items';
import {
  mcpItemId,
  turnCapabilityItems,
  turnItemSources,
  type TurnCapabilityItem,
} from './delegate-capability-picks';
import type { PluginListUser } from './agent-host-in-process';
import { holdsUnapprovedMods, type ClaudeModChoices } from './claude-mods';
import {
  chatPluginIds,
  claudePluginId,
  notePersonsPlugins,
  notePluginPicks,
  withPackagePick,
} from './chat-turn-session-reuse';
import { DaemonWorkspaceScopeUnservedError } from './chat-workspace-port';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  isWorkflowAssistantProject,
  runWorkflowScopeHostWork,
} from './chat-host-workflow-scopes';
import {
  mergeChatPluginSelections,
  normalizePluginSelections,
} from './chat-repository-port';
import { isCoworkTurnChat } from './canopy-turn-tools';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import type { CodexTurnBuilder } from './codex-compat-build';
import {
  isAgentModelId,
  type DaemonTurnAgents,
  type TurnAgent,
} from './chat-turn-agents';
import {
  movedAgentRefusal,
  type TurnAgentPluginPorts,
} from './chat-turn-agent-plugins';
import { pluginIdOf } from '@canopy/core-runtime/node/agent/plugin-refusal-details';
import type { PluginRefusalNote } from './plugin-refusal-note';

const REASONS_SHOWN = 5;
const REASON_SHOWN_MAX = 400;

const SKILL_COPY_FAULTS: Readonly<Record<TurnSkillCopyFault, string>> = {
  unreadable: "its folder can't be read",
  outside_link: 'it links to a file outside its own folder',
  too_large: 'its folder is too large',
  unsafe_name: "its name can't be used as a folder name",
  same_name: 'another skill of this chat has the same name',
};

const quoted = (names: readonly string[]): string =>
  names.map((name) => `"${name}"`).join(', ');

interface ShownNames {
  readonly skill: (name: string) => string | undefined;
  readonly plugin: (name: string) => string | undefined;
}

function namesPickedBy(tab: unknown): ShownNames {
  const picks: unknown = Reflect.get(Object(tab), 'pluginSelections');
  const shown =
    (list: string, key: string) =>
    (name: string): string | undefined => {
      const refs: unknown = Reflect.get(Object(picks), list);
      return Array.isArray(refs) &&
        refs.some((ref: unknown) => Reflect.get(Object(ref), key) === name)
        ? name
        : undefined;
    };
  return {
    skill: shown('skillRefs', 'skillName'),
    plugin: shown('pluginRefs', 'pluginName'),
  };
}

const skillLabel = (name: string, names: ShownNames): string =>
  names.skill(name) === undefined
    ? 'A skill from your defaults, a collection or a plugin'
    : `The skill "${name}"`;

const pluginLabel = (name: string, names: ShownNames): string =>
  names.plugin(name) === undefined
    ? 'A plugin from your defaults or a collection'
    : `The plugin "${name}"`;

async function holdsLink(
  dir: string,
  except: readonly string[] = [],
): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (except.includes(entry.name)) continue;
    const child = join(dir, entry.name);
    if (
      entry.isSymbolicLink() ||
      (entry.isDirectory() && (await holdsLink(child)))
    )
      return true;
  }
  return false;
}

async function skillHoldsLink(sourceDir: string): Promise<boolean> {
  const root = await realpath(sourceDir);
  const file = await realpath(join(root, 'SKILL.md'));
  return !file.startsWith(root + sep) || holdsLink(root, ['SKILL.md', '.git']);
}

async function codexRefusals(
  { plugins, skills }: WorkerAgentTurnCapabilities,
  names: ShownNames,
): Promise<string[]> {
  const items = [
    ...plugins.map(({ pluginName, path, provider, mode }) => ({
      what: pluginLabel(pluginName, names),
      linked: (): Promise<boolean> =>
        provider === 'codex' && mode === 'native'
          ? holdsLink(path)
          : Promise.resolve(false),
    })),
    ...skills.map(({ name, sourceDir }) => ({
      what: skillLabel(name, names),
      linked: (): Promise<boolean> => skillHoldsLink(sourceDir),
    })),
  ];
  const reasons: string[] = [];
  for (const { what, linked } of items)
    if (await linked().catch(() => false))
      reasons.push(
        `${what} can't be used with Codex: its folder contains a link.`,
      );
  if (reasons.length > 0) return Array.from(new Set(reasons));
  const own = [
    ...plugins.map(({ pluginName }) => names.plugin(pluginName)),
    ...skills.map(({ name }) => names.skill(name)),
  ].filter((name) => name !== undefined);
  const more = items.length - Math.min(own.length, REASONS_SHOWN);
  return [
    own.length === 0
      ? "Codex couldn't load one of this chat's skills or plugins."
      : `Codex couldn't load one of these: ${quoted(own.slice(0, REASONS_SHOWN))}${more > 0 ? ` and ${String(more)} more` : ''}.`,
  ];
}

function refusalText(
  reasons: readonly string[],
  what = "This message wasn't sent, because this chat's skills and plugins can't all be used.",
): string {
  const more = reasons.length - REASONS_SHOWN;
  return [
    what,
    ...reasons
      .slice(0, REASONS_SHOWN)
      .map((reason) => reason.slice(0, REASON_SHOWN_MAX)),
    ...(more > 0 ? [`And ${String(more)} more.`] : []),
  ].join(' ');
}

export const delegateUnpreparedText = (reasons: readonly string[]): string =>
  refusalText(
    reasons,
    "The delegate didn't start, because it can't be given all of this turn's skills, plugins and MCP servers.",
  );

export class AgentTurnUnpreparedError extends CanopyOperationError {
  constructor(
    readonly reasons: readonly string[],
    cause?: unknown,
    readonly fault?: 'service_cannot_load',
    readonly plugins: readonly string[] = [],
  ) {
    super(
      {
        kind: 'failed_precondition',
        code: 'worker.agent.capabilitiesUnprepared',
        message: refusalText(reasons),
        retry: { kind: 'never' },
      },
      cause === undefined ? undefined : { cause },
    );
  }
}

export type OpenCodeTurnSources = Pick<
  WorkerAgentTurnCapabilities,
  'plugins' | 'skills' | 'skippedMcpServers'
> & {
  readonly turnedOff?: readonly { marketplaceId: string; pluginName: string }[];
};

const SOURCE_FOLDER_AGENTS: ReadonlyMap<string, string> = new Map([
  ['cursor', 'Cursor'],
  ['copilot', 'Copilot'],
  ['antigravity', 'Google'],
  ['opencode', 'OpenCode'],
]);

interface GivenToTurn {
  readonly scope: WorkerAgentTurnScope;
  readonly asked: Omit<DaemonTurnCapabilitiesRequest, 'mcp'>;
  readonly attended?: boolean;
  readonly mayExpandAgents?: true;
  readonly leavesOutUnready?: true;
  readonly sources: WorkerAgentTurnCapabilities;
  readonly names: ShownNames;
  readonly claude?: readonly { readonly id: string; readonly path: string }[];
}

export interface DelegateCapabilitiesRequest {
  readonly key: string;
  readonly provider: 'claude' | 'codex';
  readonly cwd: string;
  readonly inherit: boolean;
  readonly picked: readonly string[];
  readonly within?: readonly string[];
}

export interface DelegateCapabilities {
  readonly items: readonly string[];
  readonly sources?: WorkerAgentTurnCapabilities;
  readonly mcpServerNames: readonly string[];
  readonly readRoots: readonly string[];
  readonly claude?: {
    readonly plugins: readonly string[];
    readonly skillNames: readonly string[];
    readonly mcpServers: ReturnType<typeof ClaudeServers>;
  };
  readonly codex?: {
    readonly roots: CodexTurnCapabilityRoots;
    readonly mcpServers: ReturnType<typeof CodexServers>;
  };
  release(): void;
}

export interface AgentItemsLoad {
  readonly key: string;
  readonly provider: 'claude' | 'codex';
  readonly cwd: string;
  readonly agent: CoreAgentPluginSelections;
  readonly approved: AgentItems;
  readonly beside?: DelegateCapabilities;
}

export interface LoadedAgentItems {
  readonly given: DelegateCapabilities;
  readonly servers: readonly string[];
  readonly taken?: string;
}

const NO_SOURCES: WorkerAgentTurnCapabilities = {
  skills: [],
  plugins: [],
  mcpServers: [],
  unprepared: [],
};

function withoutRef<T extends { readonly ref: unknown }>({
  ref,
  ...item
}: T): Omit<T, 'ref'> {
  void ref;
  return item;
}

function besideTurn(
  turn: WorkerAgentTurnCapabilities,
  own: WorkerAgentTurnCapabilities,
): WorkerAgentTurnCapabilities {
  const used = new Set(turn.skills.map(({ name }) => name));
  const skills = own.skills.map((skill) => {
    let { name } = skill;
    for (let again = 2; used.has(name); again += 1)
      name = `${skill.name}-${String(again)}`;
    used.add(name);
    return { ...skill, name };
  });
  return {
    skills: [...turn.skills, ...skills],
    plugins: [...turn.plugins, ...own.plugins],
    mcpServers: [...(turn.mcpServers ?? []), ...(own.mcpServers ?? [])],
    unprepared: [],
  };
}

export interface TurnCapabilityOffer {
  readonly items: readonly TurnCapabilityItem[];
  agentItems?(
    agent: CoreAgentPluginSelections,
    provider: 'claude' | 'codex',
    signal: AbortSignal,
  ): Promise<AgentItems | undefined>;
  loadAgentItems?(
    load: AgentItemsLoad,
    signal: AbortSignal,
  ): Promise<LoadedAgentItems>;
  prepare(
    request: DelegateCapabilitiesRequest,
    signal: AbortSignal,
  ): Promise<DelegateCapabilities>;
}

const SOURCE_AGENTS_WITH_MCP_SERVERS: ReadonlySet<string> = new Set([
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
]);

const agentTheAppKnowsWithTheSameRules = (
  provider:
    | 'claude'
    | 'codex'
    | 'opencode'
    | 'antigravity'
    | 'copilot'
    | 'cursor',
  isBot: boolean,
): DaemonTurnCapabilitiesRequest['provider'] => {
  if (provider === 'cursor' || provider === 'copilot')
    return isBot ? 'opencode' : 'claude';
  return provider === 'antigravity' ? 'claude' : provider;
};

type AgentInChat = Pick<WorkerAgentTurnRunParams, 'providerId' | 'scope'>;

export type TurnUnreadyPicks = readonly Omit<
  NonNullable<WorkerAgentTurnCapabilities['unreadyPicks']>[number],
  'mark'
>[];

interface PreparedTurn {
  readonly given?: GivenToTurn;
  readonly claude?: GivenToTurn['claude'];
  readonly sources?: OpenCodeTurnSources;
  readonly codexRoots: CodexTurnCapabilityRoots;
  readonly mcp?: DaemonTurnMcp;
  readonly leavesOutServers?: true;
  readonly unready?: TurnUnreadyPicks;
  readonly leftOutMarks?: ReadonlySet<string>;
  readonly skipped?: readonly SkippedPick[];
  readonly release?: () => void;
}

export type DaemonTurnPicks = NonNullable<PersistedChatTab['pluginSelections']>;

export type DaemonTurnCapabilityParams = Pick<
  WorkerAgentTurnRunParams,
  'turnRunId' | 'scope' | 'providerId'
> &
  Partial<Pick<WorkerAgentTurnRunParams, 'launch'>> & {
    readonly checksOnly?: true;
  };

const AGENT_BRINGS_PICKS =
  'This chat uses an Agent. If the Agent brings it, edit the Agent or choose another model.';

const DEFAULT_PICKS_UNREAD =
  "Your default skills and plugins couldn't be read. Send your message again.";

const MCP_SERVERS_NEED_PERSON =
  "This chat's MCP servers can only be used in a turn that you start yourself.";

const SCHEDULE_LACKS_MCP_SERVERS =
  "A schedule that a Bot set up, or whose author isn't known, can't use this chat's MCP servers with Codex. Its message was not run. Remove those servers from the chat, or choose a Claude model.";

const SCHEDULE_AGENT_LACKS_MCP_SERVERS =
  "In a schedule's turn, a Codex delegate can't use the MCP servers its Agent brings. Use a Claude Agent instead.";

const MCP_SERVERS_UNREADABLE =
  "This chat's MCP servers couldn't be read. Update the app, then send your message again.";

const AUTOMATION_UNREAD =
  "What this automation may use couldn't be read. Run it again.";

const APP_NEEDED = 'The app is needed for them, and it is not connected.';
const AGENT_CHANGED =
  "What this Agent uses changed, or the app didn't prepare exactly what was approved. Delegate again.";
const PICKS_GREW =
  'They changed after this turn began. Send a new message, then delegate again.';

export interface DaemonTurnCapabilities {
  runsMcpServers?(turn: Omit<DaemonTurnCapabilityParams, 'turnRunId'>): boolean;
  addsMcpServers?(
    turn: DaemonTurnCapabilityParams,
    signal: AbortSignal,
  ): Promise<'yes' | 'no' | 'needs_person'>;
  readonly roots: readonly string[];
  readonly skillRoots: readonly string[];
  prepare(
    params: DaemonTurnCapabilityParams,
    signal: AbortSignal,
    picks?: DaemonTurnPicks,
  ): Promise<void>;
  claude(turnRunId: string): readonly unknown[] | undefined;
  codexRoots(turnRunId: string): CodexTurnCapabilityRoots | undefined;
  mcpServers(turnRunId: string): DaemonTurnMcp | undefined;
  leavesOutServers(turnRunId: string): boolean;
  unready(turnRunId: string): TurnUnreadyPicks;
  leftOutMarks(turnRunId: string): ReadonlySet<string> | undefined;
  skipped(turnRunId: string): readonly SkippedPick[];
  cursor(turnRunId: string): OpenCodeTurnSources | undefined;
  copilot(turnRunId: string): OpenCodeTurnSources | undefined;
  opencode(turnRunId: string): OpenCodeTurnSources | undefined;
  antigravity(turnRunId: string): OpenCodeTurnSources | undefined;
  forDelegates(turnRunId: string): TurnCapabilityOffer | undefined;
  forget(turnRunId: string): void;
}

export interface DaemonTurnCapabilitiesOptions {
  readonly dataRoot: string;
  readonly repository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined;
  readonly store: () => Pick<ChatPluginStore, 'project' | 'copyTurnSkills'>;
  readonly modChoices?: () => Promise<ClaudeModChoices | undefined>;
  readonly ask?: (
    request: DaemonTurnCapabilitiesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentTurnCapabilities>;
  readonly withoutApp?: (turnRunId: string) => boolean;
  readonly askAgentItems?: AskAgentItems;
  readonly automationGrants?: DaemonAutomationGrantsReader;
  readonly buildCodex: CodexTurnBuilder;
  readonly mcp?: {
    readonly leases: DaemonTurnMcpLeases;
    readonly resolveCwd: (
      scope: WorkerAgentTurnScope,
      cwdRootId: string,
    ) => Promise<string | null>;
    readonly turnStarter: DaemonTurnStarterReader;
    readonly turnStartedBy?: ReturnType<typeof createDaemonTurnStartedByReader>;
    readonly askedByPerson?: (
      scope: WorkerAgentTurnScope,
      messageId: string,
    ) => Promise<boolean>;
    readonly runsAutomation?: (
      scope: WorkerAgentTurnScope,
      messageId: string,
    ) => Promise<boolean>;
    readonly runsSchedule?: (
      scope: WorkerAgentTurnScope,
      messageId: string,
    ) => Promise<boolean>;
  };
  readonly turnAgents?: Pick<DaemonTurnAgents, 'ofTurn'>;
  readonly agentPlugins?: TurnAgentPluginPorts;
  readonly workflowDefaults?: () => Promise<DaemonTurnPicks | undefined>;
  readonly hide?: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly onRefused?: PluginRefusalNote;
}

const REASON_UNHIDDEN =
  "Saved secrets couldn't be hidden in the reason, so it isn't shown.";

export function hiddenReasons(
  hide: DaemonSecretHiding,
  reasons: readonly string[],
): string[] {
  return reasons.map((reason) => {
    const cutByApp = reason.length >= WORKER_AGENT_TURN_CAPABILITY_REASON_MAX;
    const shown = hide(
      { reason, truncated: cutByApp },
      { mayBeCut: true },
    )?.value;
    return isRecord(shown) && typeof shown.reason === 'string'
      ? shown.reason
      : REASON_UNHIDDEN;
  });
}

function pickedByAgent({ picks }: TurnAgent, skipped: SkippedPick): boolean {
  const { collectionIds, skillRefs, pluginRefs, mcpServerRefs } = picks;
  const keys = [
    ...collectionIds.map((collectionId) =>
      installedItemKey({ kind: 'collection', collectionId }),
    ),
    ...skillRefs.map(({ sourceId, skillName }) =>
      installedItemKey({ kind: 'skill', sourceId, skillName }),
    ),
    ...pluginRefs.map(({ marketplaceId, pluginName }) =>
      installedItemKey({ kind: 'plugin', marketplaceId, pluginName }),
    ),
    ...(mcpServerRefs ?? []).map(({ serverId, configId }) =>
      installedItemKey({ kind: 'mcp-config', serverId, configId }),
    ),
  ];
  return (
    keys.includes(skipped.key) ||
    skipped.from.some(
      ({ collection }) => collection && collectionIds.includes(collection.id),
    )
  );
}

const NO_OWN_PICKS: DaemonTurnPicks = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

const NOTHING_PREPARED: PreparedTurn = {
  codexRoots: [],
  sources: { plugins: [], skills: [] },
};

const samePick = (one: unknown, other: unknown): boolean =>
  stableStringify(one) === stableStringify(other);

function addedPicks(
  now: DaemonTurnPicks,
  before: DaemonTurnPicks,
): DaemonTurnPicks {
  const beyond = <T>(
    each: readonly T[] | undefined,
    had: readonly T[] | undefined,
  ): T[] =>
    (each ?? []).filter((pick) => !had?.some((old) => samePick(pick, old)));
  return {
    collectionIds: beyond(now.collectionIds, before.collectionIds),
    skillRefs: beyond(now.skillRefs, before.skillRefs),
    pluginRefs: beyond(now.pluginRefs, before.pluginRefs),
    mcpServerRefs: beyond(now.mcpServerRefs, before.mcpServerRefs),
  };
}

function turnPicks(
  saved: DaemonTurnPicks | undefined,
  now: DaemonTurnPicks | undefined,
  grants: CoreChatAutomationGrants | undefined,
): DaemonTurnPicks | undefined {
  if (grants?.pluginSelections === undefined) return now;
  const own = normalizePluginSelections(grants.pluginSelections);
  return now
    ? mergeChatPluginSelections(own, addedPicks(now, saved ?? NO_OWN_PICKS))
    : own;
}

type JsonPicks = DaemonTurnCapabilitiesRequest['selections'];
type McpLeaseAsk = NonNullable<DaemonTurnCapabilitiesRequest['mcp']>;

async function orUnprepared<T>(
  step: () => Promise<T>,
  reason: string,
  signal: AbortSignal,
  plugins?: readonly string[],
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    signal.throwIfAborted();
    throw new AgentTurnUnpreparedError([reason], error, undefined, plugins);
  }
}

const jsonOf = (value: unknown): JsonPicks =>
  value === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(value)) as JsonPicks);

const holdsNoChats = (error: unknown): boolean =>
  error instanceof DaemonWorkspaceScopeUnservedError &&
  error.reason === 'workspace_scope_unverified';

interface ClaudeSetupTrial {
  readonly cwd: string;
  readonly attended: boolean;
}

export interface ClaudeSetupCapabilities {
  trialClaudePicks(
    scope: WorkerAgentTurnScope,
    trial: ClaudeSetupTrial,
    signal: AbortSignal,
  ): Promise<readonly string[] | undefined>;
}

export interface TurnMcpTrialCapabilities {
  readonly trialMcpServers: (turn: {
    readonly providerId: string;
    readonly scope: WorkerAgentTurnScope;
    readonly cwdRootId: string;
    readonly planMode: boolean;
    readonly attended: boolean;
  }) => Promise<
    { readonly asked: McpLeaseAsk; readonly end: () => void } | undefined
  >;
}

export function createDaemonTurnCapabilities(
  options: DaemonTurnCapabilitiesOptions,
): DaemonTurnCapabilities & ClaudeSetupCapabilities & TurnMcpTrialCapabilities {
  const root = join(options.dataRoot, 'chat-plugins');
  const roots = [root];
  const skillRoots = [join(root, CHAT_PLUGIN_TURN_SKILLS_DIR)];
  const prepared = new Map<string, PreparedTurn>();
  const preparing = new Map<string, Set<{ forgotten: boolean }>>();

  const readTab = async ({
    workspaceId: projectId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): Promise<PersistedChatTab | undefined> => {
    const state = await options
      .repository()
      ?.getState(
        { projectId, worktreeId },
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      )
      .catch((error: unknown) => {
        if (holdsNoChats(error)) return undefined;
        throw error;
      });
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    return tab?.kind === 'file' ? undefined : tab;
  };

  const workflowDefaults = async (): Promise<DaemonTurnPicks> => {
    const read = options.workflowDefaults;
    if (!read) throw new AgentTurnUnpreparedError([DEFAULT_PICKS_UNREAD]);
    return orUnprepared(
      async () => (await read()) ?? NO_OWN_PICKS,
      DEFAULT_PICKS_UNREAD,
      new AbortController().signal,
    );
  };

  const withAgent = async (
    tab: PersistedChatTab,
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    launch: WorkerAgentTurnRunParams['launch'] | undefined,
    signal: AbortSignal,
  ): Promise<{
    readonly tab: PersistedChatTab;
    readonly agent?: TurnAgent;
  }> => {
    const model = launch?.model.selectedModelId?.trim();
    if (!launch || !model || !isAgentModelId(model)) return { tab };
    const agent = await options.turnAgents?.ofTurn(
      {
        scope: { projectId, worktreeId },
        chatId,
        messageId: launch.prompt.messageId,
      },
      model,
      { signal, executionContext: tab.executionContext },
    );
    if (!agent) return { tab };
    const own =
      tab.pluginSelections ??
      (isWorkflowAssistantProject(projectId)
        ? await workflowDefaults()
        : NO_OWN_PICKS);
    return {
      agent,
      tab: {
        ...tab,
        pluginSelections: mergeChatPluginSelections(own, agent.picks),
      },
    };
  };

  const pluginLabelsOf = (
    { plugins }: Pick<WorkerAgentTurnCapabilities, 'plugins'>,
    names: ShownNames,
  ): ReadonlyMap<string, string> =>
    new Map(
      plugins.map(({ marketplaceId, pluginName }) => [
        claudePluginId(marketplaceId, pluginName),
        pluginLabel(pluginName, names),
      ]),
    );

  const refuseUnfit = async (
    list: readonly { readonly id: string; readonly path: string }[],
    { plugins }: Pick<WorkerAgentTurnCapabilities, 'plugins'>,
    names: ShownNames,
    usedBy?: PluginListUser,
  ): Promise<void> => {
    if (list.length === 0) return;
    const { claudePluginListRefusal } = await import('./agent-host-in-process');
    const refusal = await claudePluginListRefusal(
      list,
      roots,
      skillRoots,
      usedBy,
    );
    if (!refusal) return;
    const labels = pluginLabelsOf({ plugins }, names);
    const what =
      refusal.skill !== undefined
        ? skillLabel(refusal.skill, names)
        : (labels.get(refusal.pluginId ?? '') ?? "This chat's plugins");
    throw new AgentTurnUnpreparedError(
      [`${what} can't be used in background turns: ${refusal.reason}.`],
      refusal.cause,
      undefined,
      plugins
        .filter(
          ({ marketplaceId, pluginName }) =>
            claudePluginId(marketplaceId, pluginName) === refusal.pluginId,
        )
        .map(pluginIdOf),
    );
  };

  const claudeList = async (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    sources: WorkerAgentTurnCapabilities,
    names: ShownNames,
    signal: AbortSignal,
    usedBy: PluginListUser,
  ): Promise<{ id: string; path: string }[]> => {
    const byPerson = usedBy === 'person';
    const modChoices =
      byPerson && sources.plugins.length > 0
        ? await options.modChoices?.().catch(() => undefined)
        : undefined;
    const list: { id: string; path: string }[] = [];
    for (const {
      marketplaceId,
      pluginName,
      path,
      provider,
      removeMcpServers = false,
    } of sources.plugins) {
      signal.throwIfAborted();
      const label = pluginLabel(pluginName, names);
      const notCopied = `${label} couldn't be copied for this message.`;
      const refused = [pluginIdOf({ marketplaceId, pluginName })];
      const copy =
        provider === 'claude'
          ? await orUnprepared(
              () =>
                options.store().project(
                  {
                    kind: 'launch',
                    projectId,
                    worktreeKey: worktreeStorageKey(projectId, worktreeId),
                    chatId,
                    sourcePluginPath: path,
                    removeModules:
                      byPerson &&
                      holdsUnapprovedMods(path, pluginName, modChoices),
                    removeMcpServers,
                  },
                  { followLinks: byPerson },
                ),
              notCopied,
              signal,
              refused,
            )
          : undefined;
      if (!copy?.ok)
        throw new AgentTurnUnpreparedError(
          [
            (await holdsLink(path).catch(() => false))
              ? `${label} can't be used in background turns: it contains a link.`
              : notCopied,
          ],
          undefined,
          undefined,
          refused,
        );
      const id = claudePluginId(marketplaceId, pluginName);
      list.push({ id, path: copy.path });
    }
    const { skills } = sources;
    if (skills.length > 0) {
      signal.throwIfAborted();
      const copy = await orUnprepared(
        () =>
          options
            .store()
            .copyTurnSkills(
              skills.map(({ name, sourceDir }) => ({ name, sourceDir })),
            ),
        "This chat's skills couldn't be copied for this message. The disk may be full.",
        signal,
      );
      if (!copy.ok)
        throw new AgentTurnUnpreparedError([
          `${skillLabel(copy.skill, names)} can't be used: ${SKILL_COPY_FAULTS[copy.fault]}.`,
        ]);
      list.push({
        id: createHash('sha256')
          .update(
            JSON.stringify([
              'skills',
              ...skills.map(({ name, sourceDir }) => [name, sourceDir]),
            ]),
          )
          .digest('hex'),
        path: copy.path,
      });
    }
    await refuseUnfit(list, sources, names, usedBy);
    return list;
  };

  const codexRootsOf = async (
    sources: WorkerAgentTurnCapabilities,
    names: ShownNames,
    signal: AbortSignal,
  ): Promise<CodexTurnCapabilityRoots> => {
    const { plugins, skills } = sources;
    if (plugins.length === 0 && skills.length === 0) return [];
    try {
      const { publishCodexTurnFolders, withoutCodexPluginServers } =
        await import('./agent-host-in-process');
      return await withoutCodexPluginServers(
        options.dataRoot,
        plugins.map(({ path, ...plugin }) => ({
          ...plugin,
          pluginPath: path,
          removeMcpServers: plugin.removeMcpServers === true,
        })),
        async (split) => {
          const folders = await options.buildCodex({
            cacheRoot: join(
              options.dataRoot,
              'plugin-cache',
              'codex-compatibility',
            ),
            plugins: split,
            skills: skills.map((skill) => ({
              ...skill,
              skillMdPath: join(skill.sourceDir, 'SKILL.md'),
            })),
          });
          signal.throwIfAborted();
          return publishCodexTurnFolders(options.dataRoot, folders);
        },
      );
    } catch (error) {
      signal.throwIfAborted();
      throw new AgentTurnUnpreparedError(
        await codexRefusals(sources, names),
        error,
      );
    }
  };

  const ownsItsServers = (providerId: string): boolean =>
    providerId === 'claude' || providerId === 'codex';

  const getsMcpServers = ({ providerId, scope }: AgentInChat): boolean =>
    ownsItsServers(providerId) ||
    (SOURCE_AGENTS_WITH_MCP_SERVERS.has(providerId) &&
      !isWorkflowAssistantProject(scope.workspaceId));

  const getsSameServersWhoeverStarted = ({
    providerId,
    scope,
  }: AgentInChat): boolean =>
    ownsItsServers(providerId) && isBotProjectId(scope.workspaceId);

  const botAttendance = async (
    turn: AgentInChat,
    messageId: string,
  ): Promise<boolean | undefined> => {
    if (getsSameServersWhoeverStarted(turn)) return true;
    if (!isBotProjectId(turn.scope.workspaceId)) return undefined;
    const automated = await options.mcp?.runsAutomation?.(
      turn.scope,
      messageId,
    );
    return automated === undefined ? undefined : !automated;
  };

  const isPersonsChat = ({
    workspaceId,
  }: Pick<WorkerAgentTurnScope, 'workspaceId'>): boolean =>
    !isBotProjectId(workspaceId) && !isWorkflowAssistantProject(workspaceId);

  const mcpFolderOf = async (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ): Promise<string | null> =>
    runWorkflowScopeHostWork(
      [{ projectId: scope.workspaceId, worktreeId: scope.worktreeId }],
      () => options.mcp?.resolveCwd(scope, cwdRootId) ?? null,
    );

  const coworkHarnessOf = (
    { providerId, scope }: AgentInChat,
    cwdRootId: string,
  ): NonNullable<McpLeaseAsk['cowork']>['harness'] | undefined =>
    (providerId === 'cursor' ||
      providerId === 'copilot' ||
      providerId === 'opencode' ||
      providerId === 'antigravity') &&
    isCoworkTurnChat({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      cwdRootId,
    })
      ? providerId
      : undefined;

  const attendanceOf = async (
    { providerId, scope }: AgentInChat,
    messageId: string,
    grants: CoreChatAutomationGrants | undefined,
    { turnStarter, runsSchedule }: NonNullable<typeof options.mcp>,
  ): Promise<{
    readonly scheduled: boolean;
    readonly starter: DaemonTurnStarter | undefined;
    readonly ordinary: boolean;
  }> => {
    const scheduled =
      !isBotProjectId(scope.workspaceId) &&
      (grants !== undefined ||
        (await runsSchedule?.(scope, messageId)) === true);
    const botAttended = await botAttendance({ providerId, scope }, messageId);
    const starter =
      botAttended === undefined
        ? await turnStarter(scope, messageId)
        : undefined;
    return {
      scheduled,
      starter,
      ordinary:
        botAttended ?? (starter !== undefined && startsAsTyped(starter)),
    };
  };

  const mcpLeaseOf = async (
    {
      turnRunId,
      providerId,
      scope,
      launch,
      checksOnly,
    }: DaemonTurnCapabilityParams,
    grants: CoreChatAutomationGrants | undefined,
    trial?: ClaudeSetupTrial,
  ): Promise<
    | {
        readonly lease: DaemonTurnMcpLease;
        readonly asked: McpLeaseAsk;
        readonly scheduled: boolean;
        readonly ordinary: boolean;
        readonly fromHook: boolean;
        readonly sentByPerson: boolean;
      }
    | undefined
  > => {
    if (!options.mcp) return undefined;
    if (trial) {
      const lease = options.mcp.leases.trial();
      return {
        lease,
        scheduled: false,
        ordinary: trial.attended,
        fromHook: false,
        sentByPerson: trial.attended && isPersonsChat(scope),
        asked: { leaseId: lease.leaseId, ...trial },
      };
    }
    if (!launch) return undefined;
    const { leases, turnStartedBy } = options.mcp;
    const { messageId } = launch.prompt;
    const cwd = await mcpFolderOf(scope, launch.cwdRootId).catch(() => null);
    const coworkHarness = coworkHarnessOf(
      { providerId, scope },
      launch.cwdRootId,
    );
    if (cwd === null) {
      if (coworkHarness)
        throw new AgentTurnUnpreparedError([
          "This chat's folder couldn't be checked for MCP servers.",
        ]);
      return undefined;
    }
    const { scheduled, starter, ordinary } = await attendanceOf(
      { providerId, scope },
      messageId,
      grants,
      options.mcp,
    );
    const lease = leases.of(
      scope,
      coworkHarness || checksOnly || isDaemonScopedRun(turnRunId)
        ? 'turn'
        : 'chat',
    );
    const mayBePersons =
      starter === 'ordinary' &&
      !scheduled &&
      isPersonsChat(scope) &&
      !isDaemonScopedRun(turnRunId);
    const startedBy = mayBePersons
      ? await turnStartedBy?.(scope, messageId).catch(() => undefined)
      : undefined;
    return {
      lease,
      scheduled,
      ordinary,
      fromHook: starter === 'outside_event',
      sentByPerson: startedBy === 'person',
      asked: {
        leaseId: lease.leaseId,
        cwd,
        attended: ordinary && !scheduled,
        ...(coworkHarness && {
          cowork: {
            harness: coworkHarness,
            planMode: launch.mode.planMode === true,
          },
        }),
      },
    };
  };

  const grantsOf = async (
    { scope, launch }: DaemonTurnCapabilityParams,
    signal: AbortSignal,
  ): Promise<CoreChatAutomationGrants | undefined> => {
    const read = options.automationGrants;
    if (!read || !launch) return undefined;
    return automationGrantsIn(
      scope.workspaceId,
      await orUnprepared(
        () => read(scope, launch.prompt.messageId),
        AUTOMATION_UNREAD,
        signal,
      ),
    );
  };

  const automationAsk = (
    grants: CoreChatAutomationGrants | undefined,
  ): Pick<DaemonTurnCapabilitiesRequest, 'automation'> => {
    const { packageOverlay, sharedConnectionWrites } = grants ?? {};
    return packageOverlay === undefined && sharedConnectionWrites === undefined
      ? {}
      : {
          automation: {
            ...(packageOverlay !== undefined && { packageOverlay }),
            ...(sharedConnectionWrites && { sharedConnectionWrites }),
          },
        };
  };

  const mcpOf = async (
    { mcpServers = [], mcpServerMarks = [] }: WorkerAgentTurnCapabilities,
    lease: DaemonTurnMcpLease,
  ): Promise<DaemonTurnMcp | undefined> => {
    if (mcpServers.length === 0) {
      lease.forget();
      return undefined;
    }
    const { turnMcpServers } = await import('./agent-host-in-process');
    let checked: ReturnType<typeof turnMcpServers>;
    try {
      checked = turnMcpServers(mcpServers);
    } catch (error) {
      throw new AgentTurnUnpreparedError([MCP_SERVERS_UNREADABLE], error);
    }
    return {
      ...checked,
      marks: new Map(mcpServerMarks.map(({ name, mark }) => [name, mark])),
      hold: () => lease.hold(),
    };
  };

  const readWithoutApp = createNoAppCapabilitiesReader({
    dataRoot: options.dataRoot,
    readPreferences: () => readSavedPluginDefaults(options.dataRoot),
    readDisabledPolicy: () =>
      options.agentPlugins?.readDisabledPolicy() ??
      Promise.reject(new Error('The disabled plugins are not composed.')),
  });

  const startedAs = async (
    kind: typeof turnRunsSchedule,
    { scope, launch }: DaemonTurnCapabilityParams,
    signal: AbortSignal,
  ): Promise<boolean> =>
    launch !== undefined &&
    (await orUnprepared(
      () => kind(options.repository, scope, launch.prompt.messageId),
      SERVICE_TURN_CAPABILITIES_UNREADABLE,
      signal,
    ));

  const isAskedByPerson = async (
    { scope, launch }: DaemonTurnCapabilityParams,
    signal: AbortSignal,
  ): Promise<boolean> =>
    launch !== undefined &&
    (await orUnprepared(
      () =>
        options.mcp?.askedByPerson?.(scope, launch.prompt.messageId) ??
        Promise.resolve(false),
      SERVICE_TURN_CAPABILITIES_UNREADABLE,
      signal,
    ));

  const claudeListWithoutApp = async (
    { scope, launch }: DaemonTurnCapabilityParams,
    tab: PersistedChatTab,
    agent: TurnAgent | undefined,
    signal: AbortSignal,
  ): Promise<GivenToTurn['claude'] | undefined> => {
    const { workspaceId: projectId } = scope;
    const folder = join(options.dataRoot, 'workspaces', projectId);
    const cwd =
      launch &&
      (await options.mcp
        ?.resolveCwd(scope, launch.cwdRootId)
        .catch(() => null));
    const owner = parseWorkspaceContext(tab.executionContext ?? 'personal');
    const answer = owner
      ? await answeredWithoutApp(
          () =>
            readWithoutApp(
              {
                owner,
                project: { projectId, folder },
                runFolder: cwd ?? folder,
                agent: 'claude',
                model: launch?.model.selectedModelId ?? '',
                ...(tab.pluginSelections && { picks: tab.pluginSelections }),
                ...(tab.disabledGlobalPluginSelections && {
                  turnedOff: tab.disabledGlobalPluginSelections,
                }),
                inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
              },
              signal,
            ),
          'capabilities_unreadable',
          signal,
        )
      : noAppRefusal('capabilities_unreadable');
    signal.throwIfAborted();
    const missesAgentPicks =
      !options.ask &&
      agent !== undefined &&
      chatPluginIds({ pluginSelections: agent.picks }).length > 0;
    if (answer.kind === 'refused' || missesAgentPicks) {
      const code =
        answer.kind === 'refused' ? answer.code : 'capabilities_unsupported';
      throw new AgentTurnUnpreparedError(
        [
          code === 'capabilities_unreadable'
            ? SERVICE_TURN_CAPABILITIES_UNREADABLE
            : SERVICE_TURN_CAPABILITIES_UNSUPPORTED,
        ],
        undefined,
        code === 'capabilities_unsupported' ? 'service_cannot_load' : undefined,
      );
    }
    if (!options.ask) return undefined;
    return answer.kind === 'absent'
      ? []
      : claudeList(
          scope,
          { ...answer.settings, unprepared: [] },
          namesPickedBy(tab),
          signal,
          'chat',
        );
  };

  const neededPicks = async (
    params: DaemonTurnCapabilityParams,
    skipped: readonly SkippedPick[],
    grants: CoreChatAutomationGrants | undefined,
    agent: TurnAgent | undefined,
    signal: AbortSignal,
    trial: ClaudeSetupTrial | undefined,
    mayMissPicks: () => Promise<boolean>,
  ): Promise<SkippedPick[]> => {
    if (skipped.length === 0) return [];
    const forBot =
      isBotProjectId(params.scope.workspaceId) ||
      skipped.some(({ from }) => from.some(({ place }) => place === 'bot'));
    const nobodyLogsIn =
      !isBotProjectId(params.scope.workspaceId) &&
      skipped.some(({ cause }) => cause === 'login') &&
      !(trial ? trial.attended : await isAskedByPerson(params, signal));
    const needsLogin = ({ cause }: SkippedPick): boolean =>
      nobodyLogsIn && cause === 'login';
    if (!forBot && (await mayMissPicks())) return skipped.filter(needsLogin);
    const runsByItself =
      skipped.some(isOwnPick) &&
      (grants !== undefined ||
        (await startedAs(
          forBot ? turnRunsWithoutPerson : turnRunsSchedule,
          params,
          signal,
        )));
    return skipped.filter(
      (pick) =>
        (runsByItself && isOwnPick(pick)) ||
        needsLogin(pick) ||
        (agent !== undefined && pickedByAgent(agent, pick)),
    );
  };

  const prepareTurn = async (
    params: DaemonTurnCapabilityParams,
    signal: AbortSignal,
    picks: DaemonTurnPicks | undefined,
    keepTurn: (turn: PreparedTurn) => void,
    trial?: ClaudeSetupTrial,
  ): Promise<void> => {
    const { scope, providerId } = params;
    let skipped: readonly SkippedPick[] = [];
    let unready: TurnUnreadyPicks = [];
    let sentWithoutPerson: Promise<boolean> | undefined;
    const mayMissPicks = (): Promise<boolean> =>
      (sentWithoutPerson ??= startedAs(turnMayMissPicks, params, signal));
    let leftOutMarks: ReadonlySet<string> | undefined;
    const keep = (turn: PreparedTurn): void =>
      keepTurn({
        ...turn,
        ...(skipped.length > 0 && {
          skipped: skipped.map(withHiddenReason(scope)),
        }),
        ...(unready.length > 0 && { unready }),
        ...(leftOutMarks && { leftOutMarks }),
      });
    if (
      providerId !== 'claude' &&
      providerId !== 'codex' &&
      providerId !== 'cursor' &&
      providerId !== 'copilot' &&
      providerId !== 'opencode' &&
      providerId !== 'antigravity'
    )
      return;
    const sourceFolderAgent = SOURCE_FOLDER_AGENTS.get(providerId);
    const ask = options.withoutApp?.(params.turnRunId)
      ? undefined
      : options.ask;
    const alone = !ask && providerId === 'claude';
    if (alone && trial) return;
    signal.throwIfAborted();
    if (alone && (await startedAs(turnRunsSchedule, params, signal))) return;
    const stored = await readTab(scope);
    if (!stored) {
      keep(NOTHING_PREPARED);
      return;
    }
    const grants = await grantsOf(params, signal);
    const chosen = turnPicks(stored.pluginSelections, picks, grants);
    const { tab, agent } = await withAgent(
      { ...stored, ...(chosen && { pluginSelections: chosen }) },
      scope,
      params.launch,
      signal,
    );
    if (!ask) {
      if (grants?.packageOverlay)
        throw new AgentTurnUnpreparedError([APP_NEEDED]);
      if (alone) {
        const list = await claudeListWithoutApp(params, tab, agent, signal);
        if (list) {
          notePluginPicks(list, chatPluginIds(tab), agent?.version);
          keep({ claude: list, codexRoots: [] });
        }
        return;
      }
      if (chatPluginIds(tab).length > 0)
        throw new AgentTurnUnpreparedError([
          `${sourceFolderAgent ?? 'Codex'} can only use them while the app runs this chat.`,
        ]);
      keep(NOTHING_PREPARED);
      return;
    }
    const mayUseMcpServers = getsMcpServers({ providerId, scope });
    const mcpLease = mayUseMcpServers
      ? await mcpLeaseOf(params, grants, trial)
      : undefined;
    const release = mcpLease?.lease.hold();
    const withholdsServers = isDaemonScopedRun(params.turnRunId);
    const asked: GivenToTurn['asked'] = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      provider: agentTheAppKnowsWithTheSameRules(
        providerId,
        isBotProjectId(scope.workspaceId),
      ),
      selections: jsonOf(tab.pluginSelections),
      turnedOff: jsonOf(tab.disabledGlobalPluginSelections),
      inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
      ...automationAsk(grants),
    };
    try {
      const { unreadyPicks = [], ...ready } = await ask(
        { ...asked, ...(mcpLease && { mcp: mcpLease.asked }) },
        signal,
      );
      signal.throwIfAborted();
      const leavesOutUnready =
        unreadyPicks.length > 0 &&
        !isBotProjectId(scope.workspaceId) &&
        (await mayMissPicks());
      const answer = leavesOutUnready
        ? ready
        : refusedWithUnreadyPicks({
            ...ready,
            ...(unreadyPicks.length > 0 && { unreadyPicks }),
          });
      if (leavesOutUnready)
        unready = unreadyPicks.map(({ kind, name, reason }) => ({
          kind,
          name,
          reason,
        }));
      if (withholdsServers) release?.();
      const sources: WorkerAgentTurnCapabilities = withholdsServers
        ? { ...answer, mcpServers: [] }
        : answer;
      skipped = sources.skippedPicks ?? [];
      const needed = await neededPicks(
        params,
        skipped,
        grants,
        agent,
        signal,
        trial,
        mayMissPicks,
      );
      if ((skipped.length > 0 || leavesOutUnready) && (await mayMissPicks()))
        leftOutMarks = new Set(
          unreadyPicks.flatMap(({ mark }) => (mark ? [mark] : [])),
        );
      const unprepared = [
        ...sources.unprepared,
        ...needed.map(({ reason }) => reason),
      ];
      if (unprepared.length > 0)
        throw new AgentTurnUnpreparedError(
          isAgentModelId(params.launch?.model.selectedModelId?.trim() ?? '')
            ? [...unprepared.slice(0, REASONS_SHOWN - 1), AGENT_BRINGS_PICKS]
            : unprepared,
        );
      const refusal =
        agent &&
        (await movedAgentRefusal(agent, sources, options.agentPlugins));
      signal.throwIfAborted();
      if (refusal) throw new AgentTurnUnpreparedError([refusal]);
      const mcp =
        mcpLease && !withholdsServers && (await mcpOf(sources, mcpLease.lease));
      const held = release && { release };
      if (sourceFolderAgent) {
        const { plugins, skills } = sources;
        const turnedOff = tab.disabledGlobalPluginSelections?.pluginRefs;
        keep({
          codexRoots: [],
          sources: {
            plugins,
            skills,
            ...(mcpLease?.asked.cowork &&
              sources.skippedMcpServers && {
                skippedMcpServers: sources.skippedMcpServers,
              }),
            ...(turnedOff?.length &&
              providerId !== 'antigravity' && { turnedOff }),
          },
          ...(mcp && !mcpLease.asked.cowork?.planMode && { mcp }),
          ...held,
        });
        return;
      }
      const names = namesPickedBy(tab);
      if (
        mcp &&
        providerId === 'codex' &&
        !mcpLease.asked.attended &&
        isWorkflowAssistantProject(scope.workspaceId)
      )
        throw new AgentTurnUnpreparedError([MCP_SERVERS_NEED_PERSON]);
      const servesCodex =
        mcpLease?.ordinary === true || mcpLease?.fromHook === true;
      const lacksServers =
        mcp && providerId === 'codex' && mcpLease.scheduled && !servesCodex;
      if (
        lacksServers &&
        !(await startedAs(turnSentBySchedule, params, signal))
      )
        throw new AgentTurnUnpreparedError([SCHEDULE_LACKS_MCP_SERVERS]);
      const attended = mcpLease?.asked.attended;
      const given: GivenToTurn = {
        scope,
        asked,
        names,
        ...(attended !== undefined && { attended }),
        ...(mcpLease?.ordinary && { mayExpandAgents: true as const }),
        ...(leavesOutUnready && { leavesOutUnready: true as const }),
        sources: {
          ...sources,
          mcpServers:
            providerId === 'claude' || servesCodex
              ? (sources.mcpServers ?? [])
              : [],
        },
      };
      if (providerId === 'codex') {
        if (mcp && !lacksServers && params.launch?.mode?.planMode === true)
          throw new AgentTurnUnpreparedError([
            "This plan can't use the chat's MCP servers. Turn off plan mode or remove those servers and try again.",
          ]);
        const codexRoots = await codexRootsOf(sources, names, signal);
        keep({
          given,
          codexRoots,
          ...(mcp && servesCodex && { mcp }),
          ...(lacksServers && { leavesOutServers: true as const }),
          ...held,
        });
        return;
      }
      const byPerson = mcpLease?.sentByPerson === true;
      const list = await claudeList(
        scope,
        sources,
        names,
        signal,
        byPerson ? 'person' : 'chat',
      );
      if (byPerson) notePersonsPlugins(list);
      notePluginPicks(
        list,
        chatPluginIds(withPackagePick(tab, grants?.packageOverlay)),
        agent?.version,
      );
      keep({
        given: { ...given, claude: list },
        claude: list,
        codexRoots: [],
        ...(mcp && { mcp }),
        ...held,
      });
    } catch (error) {
      release?.();
      throw error;
    }
  };

  const withHiddenReasons = (
    scope: WorkerAgentTurnScope,
    error: unknown,
  ): unknown =>
    error instanceof AgentTurnUnpreparedError && options.hide
      ? new AgentTurnUnpreparedError(
          hiddenReasons(options.hide(scope), error.reasons),
          Reflect.get(error, 'cause'),
          error.fault,
          error.plugins,
        )
      : error;
  const withHiddenReason =
    (scope: WorkerAgentTurnScope) =>
    (pick: SkippedPick): SkippedPick => {
      const [reason = REASON_UNHIDDEN] = options.hide
        ? hiddenReasons(options.hide(scope), [pick.reason])
        : [pick.reason];
      return { ...pick, reason };
    };

  const noteRefusal = async (
    { scope, launch }: DaemonTurnCapabilityParams,
    error: unknown,
  ): Promise<void> => {
    if (!options.onRefused || !(error instanceof AgentTurnUnpreparedError))
      return;
    const { plugins, reasons } = error;
    const tab = await readTab(scope).catch(() => undefined);
    options.onRefused({
      scope,
      messageId: launch?.prompt.messageId,
      plugins,
      picks: tab?.pluginSelections?.pluginRefs,
      reasons,
    });
  };
  const hidingReasons = <T>(
    { scope }: GivenToTurn,
    work: Promise<T>,
  ): Promise<T> =>
    work.catch((error: unknown) => {
      throw withHiddenReasons(scope, error);
    });

  const askFor = async (
    request: DaemonTurnCapabilitiesRequest,
    signal: AbortSignal,
    leavesOutUnready = false,
  ): Promise<WorkerAgentTurnCapabilities> => {
    if (!options.ask) throw new AgentTurnUnpreparedError([APP_NEEDED]);
    const { unreadyPicks, ...ready } = await options.ask(request, signal);
    signal.throwIfAborted();
    const sources =
      leavesOutUnready || unreadyPicks === undefined
        ? ready
        : refusedWithUnreadyPicks({ ...ready, unreadyPicks });
    if (sources.unprepared.length > 0)
      throw new AgentTurnUnpreparedError(sources.unprepared);
    return sources;
  };

  const delegateSources = async (
    given: GivenToTurn,
    { provider, cwd, inherit, picked, within }: DelegateCapabilitiesRequest,
    lease: DaemonTurnMcpLease | undefined,
    signal: AbortSignal,
  ): Promise<{
    readonly sources: WorkerAgentTurnCapabilities;
    readonly items: readonly string[];
  }> => {
    const wants = (id: string): boolean =>
      (inherit || picked.includes(id)) && (!within || within.includes(id));
    const own = given.sources;
    const same = provider === given.asked.provider;
    const served = (own.mcpServers ?? []).filter((each) =>
      wants(mcpItemId(each)),
    );
    if (!same) {
      const has = new Set(turnCapabilityItems(own).map(({ id }) => id));
      const { plugins, skills } = await askFor(
        given.asked,
        signal,
        given.leavesOutUnready,
      );
      if (
        turnCapabilityItems({ plugins, skills }).some(({ id }) => !has.has(id))
      )
        throw new AgentTurnUnpreparedError([PICKS_GREW]);
    }
    const answer =
      same && served.length === 0
        ? own
        : await askFor(
            {
              ...given.asked,
              provider,
              ...(lease && {
                mcp: {
                  leaseId: lease.leaseId,
                  cwd,
                  attended: given.attended === true,
                },
              }),
            },
            signal,
            given.leavesOutUnready,
          );
    const { plugins, skills } = same ? own : answer;
    const names = new Set(served.map(({ name }) => name));
    const from = turnItemSources(own);
    const found = new Set<string>();
    const comes = (ids: readonly string[]): boolean => {
      if (ids.length === 0 || !ids.every(wants)) return false;
      for (const id of ids) found.add(id);
      return true;
    };
    const chosen: WorkerAgentTurnCapabilities = {
      plugins: plugins.filter((each) => comes(from.plugin(each))),
      skills: skills.filter((each) => comes(from.skill(each))),
      mcpServers: (answer.mcpServers ?? []).filter(({ name }) =>
        names.has(name),
      ),
      unprepared: [],
    };
    for (const server of chosen.mcpServers ?? []) found.add(mcpItemId(server));
    const missing = turnCapabilityItems(own).filter(
      ({ id, kind }) =>
        !found.has(id) &&
        (picked.includes(id) ||
          (kind === 'mcp' && names.size > 0 && wants(id))),
    );
    if (missing.length > 0)
      throw new AgentTurnUnpreparedError(
        missing.map(
          ({ kind, name }) =>
            `${
              kind === 'mcp'
                ? `The MCP server "${name}"`
                : kind === 'skill'
                  ? skillLabel(name, given.names)
                  : pluginLabel(name, given.names)
            } can't be given to a ${provider === 'claude' ? 'Claude' : 'Codex'} delegate.`,
        ),
      );
    return { sources: chosen, items: [...found] };
  };

  const materialized = async (
    { scope, claude }: Pick<GivenToTurn, 'scope' | 'claude'>,
    provider: 'claude' | 'codex',
    sources: WorkerAgentTurnCapabilities,
    names: ShownNames,
    signal: AbortSignal,
  ): Promise<Omit<DelegateCapabilities, 'items' | 'release'>> => {
    const {
      claudePluginSkillNames,
      claudeTurnMcpServers,
      codexTurnMcpServers,
      turnMcpServers,
    } = await import('./agent-host-in-process');
    const servers = turnMcpServers(sources.mcpServers);
    const mcpServerNames = servers.servers.map(({ name }) => name);
    if (provider === 'codex') {
      const roots = await codexRootsOf(sources, names, signal);
      return {
        mcpServerNames,
        readRoots: roots.flatMap(({ location }) =>
          location.type === 'environment' ? [fileURLToPath(location.path)] : [],
        ),
        codex: { roots, mcpServers: codexTurnMcpServers(servers) },
      };
    }
    const copied = new Set(
      sources.plugins.map(({ marketplaceId, pluginName }) =>
        claudePluginId(marketplaceId, pluginName),
      ),
    );
    const inherited = claude?.filter(({ id }) => copied.has(id)) ?? [];
    await refuseUnfit(inherited, sources, names);
    const list = [
      ...inherited,
      ...(await claudeList(
        scope,
        claude ? { ...sources, plugins: [] } : sources,
        names,
        signal,
        'delegate',
      )),
    ];
    const plugins = list.map(({ path }) => path);
    return {
      mcpServerNames,
      readRoots: plugins,
      claude: {
        plugins,
        skillNames: await claudePluginSkillNames(plugins),
        mcpServers: claudeTurnMcpServers(servers),
      },
    };
  };

  const heldLease = (lease: DaemonTurnMcpLease | undefined): (() => void) => {
    const unhold = lease?.hold();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      unhold?.();
      lease?.end();
    };
  };

  const prepareDelegate = async (
    given: GivenToTurn,
    request: DelegateCapabilitiesRequest,
    signal: AbortSignal,
  ): Promise<DelegateCapabilities> => {
    const lease =
      given.attended === undefined
        ? undefined
        : options.mcp?.leases.of({ ...given.scope, chatId: request.key });
    const release = heldLease(lease);
    try {
      const { sources, items } = await delegateSources(
        given,
        request,
        lease,
        signal,
      );
      return {
        ...(await materialized(
          given,
          request.provider,
          sources,
          given.names,
          signal,
        )),
        items,
        sources,
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  };

  const askItems = async (
    { asked: { automation: _automation, ...asked } }: GivenToTurn,
    agent: CoreAgentPluginSelections,
    provider: 'claude' | 'codex',
    signal: AbortSignal,
    load?: AgentItemsRequest['load'],
  ): Promise<WorkerAgentDelegateItems | undefined> => {
    void _automation;
    const answer = await options.askAgentItems?.(
      {
        ...asked,
        provider,
        agent: JSON.parse(JSON.stringify(agent)) as AgentItemsRequest['agent'],
        ...(load && { load }),
      },
      signal,
    );
    signal.throwIfAborted();
    if (answer && answer.unprepared.length > 0)
      throw new AgentTurnUnpreparedError(answer.unprepared);
    return answer;
  };

  const loadAgentItems = async (
    given: GivenToTurn,
    { key, provider, cwd, agent, approved, beside }: AgentItemsLoad,
    signal: AbortSignal,
  ): Promise<LoadedAgentItems> => {
    const lease =
      given.mayExpandAgents === true
        ? options.mcp?.leases.of({ ...given.scope, chatId: `${key}:agent` })
        : undefined;
    if (!lease) throw new AgentTurnUnpreparedError([APP_NEEDED]);
    if (
      provider === 'codex' &&
      given.attended !== true &&
      approved.extras.some(({ servers }) => servers.length > 0)
    )
      throw new AgentTurnUnpreparedError([SCHEDULE_AGENT_LACKS_MCP_SERVERS]);
    const release = heldLease(lease);
    try {
      const answer = await askItems(given, agent, provider, signal, {
        refs: approved.extras.map(({ ref }) => ref),
        mcp: { leaseId: lease.leaseId, cwd, attended: given.attended === true },
      });
      const loaded = answer?.loaded;
      if (
        !loaded ||
        agentItemsDigest(answer.items) !== agentItemsDigest(approved.all) ||
        agentItemsNotLoaded(approved.extras, loaded)
      )
        throw new AgentTurnUnpreparedError([AGENT_CHANGED]);
      const sources: WorkerAgentTurnCapabilities = {
        skills: loaded.skills.map(withoutRef),
        plugins: loaded.plugins.map(withoutRef),
        mcpServers: loaded.mcpServers ?? [],
        unprepared: [],
      };
      const servers = (sources.mcpServers ?? []).map(({ name }) => name);
      const taken = servers.find((name) =>
        beside?.mcpServerNames.includes(name),
      );
      const shown = namesPickedBy({ pluginSelections: agent });
      const together =
        taken === undefined
          ? besideTurn(beside?.sources ?? NO_SOURCES, sources)
          : NO_SOURCES;
      return {
        given: {
          ...(await materialized(
            { scope: given.scope },
            provider,
            together,
            {
              skill: (name) => given.names.skill(name) ?? shown.skill(name),
              plugin: (name) => given.names.plugin(name) ?? shown.plugin(name),
            },
            signal,
          )),
          items: beside?.items ?? [],
          sources: together,
          release,
        },
        servers,
        ...(taken !== undefined && { taken }),
      };
    } catch (error) {
      release();
      throw error;
    }
  };

  const runsMcpServers: NonNullable<
    DaemonTurnCapabilities['runsMcpServers']
  > = (turn) =>
    options.ask !== undefined &&
    options.mcp !== undefined &&
    (isBotProjectId(turn.scope.workspaceId) ||
      isWorkflowAssistantProject(turn.scope.workspaceId) ||
      ((turn.providerId === 'copilot' ||
        turn.providerId === 'opencode' ||
        turn.providerId === 'antigravity') &&
        turn.launch?.surface === 'worktree' &&
        isDaemonWorktreeScope(turn.scope) &&
        isCoworkRoot(turn.scope.workspaceId, turn.launch.cwdRootId))) &&
    getsMcpServers(turn);

  return {
    runsMcpServers,
    async addsMcpServers(turn, signal) {
      if (runsMcpServers(turn)) return 'yes';
      const { turnRunId, providerId, scope, launch } = turn;
      if (
        !options.ask ||
        !options.mcp ||
        options.withoutApp?.(turnRunId) ||
        !ownsItsServers(providerId) ||
        launch?.surface !== 'worktree' ||
        !isDaemonWorktreeScope(scope)
      )
        return 'no';
      if (isDaemonScopedRun(turnRunId)) return 'needs_person';
      const { starter, scheduled } = await attendanceOf(
        { providerId, scope },
        launch.prompt.messageId,
        await grantsOf(turn, signal),
        options.mcp,
      );
      return starter === 'ordinary' &&
        !scheduled &&
        (await isAskedByPerson(turn, signal))
        ? 'yes'
        : 'needs_person';
    },
    roots,
    skillRoots,
    async trialMcpServers({
      providerId,
      scope,
      cwdRootId,
      planMode,
      attended,
    }) {
      if (!options.mcp || !getsMcpServers({ providerId, scope }))
        return undefined;
      const cwd = await mcpFolderOf(scope, cwdRootId);
      if (cwd === null) return undefined;
      const harness = coworkHarnessOf({ providerId, scope }, cwdRootId);
      const trial = options.mcp.leases.trial();
      return {
        asked: {
          leaseId: trial.leaseId,
          cwd,
          attended,
          ...(harness && { cowork: { harness, planMode } }),
        },
        end: () => trial.end(),
      };
    },
    async trialClaudePicks(scope, trial, signal) {
      let picked: readonly string[] | undefined;
      await prepareTurn(
        { scope, providerId: 'claude', turnRunId: randomUUID() },
        signal,
        undefined,
        (turn) => {
          turn.release?.();
          picked = turn.claude?.map(({ path }) => path);
        },
        trial,
      );
      return picked;
    },
    async prepare(params, signal, picks) {
      const { turnRunId, scope } = params;
      const attempt = { forgotten: false };
      const attempts = preparing.get(turnRunId) ?? new Set();
      preparing.set(turnRunId, attempts.add(attempt));
      try {
        await prepareTurn(params, signal, picks, (turn) => {
          if (attempt.forgotten) throw canopyCancelledError();
          const earlier = prepared.get(turnRunId);
          prepared.set(turnRunId, turn);
          earlier?.release?.();
        });
      } catch (error) {
        const shown = withHiddenReasons(scope, error);
        const onlyTriesMoreTools = picks !== undefined;
        if (!onlyTriesMoreTools) void noteRefusal(params, shown);
        throw shown;
      } finally {
        attempts.delete(attempt);
        if (attempts.size === 0 && preparing.get(turnRunId) === attempts)
          preparing.delete(turnRunId);
      }
    },
    claude: (turnRunId) => prepared.get(turnRunId)?.claude,
    codexRoots: (turnRunId) => prepared.get(turnRunId)?.codexRoots,
    cursor: (turnRunId) => prepared.get(turnRunId)?.sources,
    copilot: (turnRunId) => prepared.get(turnRunId)?.sources,
    opencode: (turnRunId) => prepared.get(turnRunId)?.sources,
    antigravity: (turnRunId) => prepared.get(turnRunId)?.sources,
    mcpServers: (turnRunId) => prepared.get(turnRunId)?.mcp,
    leavesOutServers: (turnRunId) =>
      prepared.get(turnRunId)?.leavesOutServers === true,
    unready: (turnRunId) => prepared.get(turnRunId)?.unready ?? [],
    leftOutMarks: (turnRunId) => prepared.get(turnRunId)?.leftOutMarks,
    skipped: (turnRunId) => prepared.get(turnRunId)?.skipped ?? [],
    forDelegates: (turnRunId) => {
      const given = prepared.get(turnRunId)?.given;
      if (!given) return undefined;
      const offer: TurnCapabilityOffer = {
        items: turnCapabilityItems(given.sources),
        prepare: (request, signal) =>
          hidingReasons(given, prepareDelegate(given, request, signal)),
      };
      if (!options.askAgentItems || !given.mayExpandAgents) return offer;
      return {
        ...offer,
        agentItems: async (agent, provider, signal) => {
          const answer = await hidingReasons(
            given,
            askItems(given, agent, provider, signal),
          );
          return answer && splitAgentItems(given.sources, answer);
        },
        loadAgentItems: (load, signal) =>
          hidingReasons(given, loadAgentItems(given, load, signal)),
      };
    },
    forget: (turnRunId) => {
      for (const attempt of preparing.get(turnRunId) ?? [])
        attempt.forgotten = true;
      prepared.get(turnRunId)?.release?.();
      prepared.delete(turnRunId);
    },
  };
}
