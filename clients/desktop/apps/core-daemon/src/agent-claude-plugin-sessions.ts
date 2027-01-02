import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  UNSAVED_PROVIDER_SESSION,
  withoutHistoryReplay,
} from './agent-unsaved-provider-session';
import {
  bindClaudeBotTools,
  botTurnToolNames,
  botTurnOf,
  ordinaryTurnStarter,
} from './agent-claude-bot-tools';
import {
  openClaudeDelegation,
  withDelegationGuidance,
  withoutNativeDelegation,
  type DaemonClaudeDelegation,
} from './agent-claude-delegation';
import type { Options as QueryOptions } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentProvider,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { isPluginFreeClaudeTurn } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  createPluginCapableSession,
  PluginCapableListRefusedError,
  validatePluginCapableList,
  type PluginCapableSessionIsolation,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-capable-session';
import {
  pluginFreeSystemPromptAppend,
  type PluginFreeCanopyRoute,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import {
  DAEMON_TURN_PAYER_LOST_MESSAGE,
  DaemonAgentTurnRefusedError,
  type DaemonAgentHostServeOptions,
  type DaemonAgentTurnWaits,
  questionAnswers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type {
  WorkerAgentTurnRunParams,
  WorkerAgentBotTool,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { DaemonClaudePluginInputs } from './agent-host-in-process';
import type { DaemonTurnMcp } from './agent-turn-mcp-leases';
import type { DaemonClaudeHostTurn } from './agent-claude-host-ports';
import type { DaemonApprovalTurn } from './agent-claude-turn-approvals';
import {
  turnRtkEnabled,
  isAdmittedClaudeSession,
} from './agent-claude-turn-admission';
import { applyClaudeQuickTurn } from './agent-claude-quick-turn';
import { leftClaudeSession } from './chat-turn-owed-seed';
import { hasQuickTurnSettings } from '@canopy/core-runtime/node/chat/quick-turn';
import {
  createClaudeFollowUps,
  isInputPickup,
  type ClaudeFollowUps,
} from './agent-claude-follow-ups';
import {
  claudeSessionModel,
  claudeTurnPayer,
  releaseLeaseAfter,
} from './agent-claude-turn-lease';
import { createDaemonClaudeTurnRecords } from './agent-claude-turn-records';
import type { RequestSender } from './agent-message-secrets';
import type { DaemonClaudeTurnMode } from './agent-turn-approval-mode';
import type { DaemonTurnLeaseHold } from './chat-turn-credentials';
import {
  daemonTurnPrompt,
  joinWithoutSecrets,
  senderWithoutSecrets,
} from './chat-turn-prompt-facts';
import { type DaemonTurnStarter, joinedStarter } from './chat-turn-starter';
import {
  projectTurnGate,
  sharedProjectGate,
  type ProjectTurnGate,
} from './project-turn-tools';
import type { DaemonTurnToolRegistration } from './canopy-tool-server';
import {
  createDaemonAppToolGrants,
  createDaemonToolGrants,
  type DaemonAppToolGrants,
  type DaemonToolGrants,
} from './canopy-turn-interface-tools';
import type { DaemonToolTurn } from './canopy-turn-tools';
import {
  DAEMON_CLAUDE_CHAT_BUSY,
  DAEMON_CLAUDE_HOST_STOPPED,
  DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS,
  DAEMON_CLAUDE_TEARDOWN_WAIT_MS,
  daemonClaudeHarnessShared as shared,
  followUpMayReturn,
  interruptClaudeSessionForStop,
  keptClaudeChatOf,
  stopTaskForClaudeSession,
  type DaemonClaudeBoundSession,
  claudeTurnProvider,
  type DaemonClaudeTurnHarnessOptions,
} from './agent-claude-turn-harness';
import { isSessionUnavailableForTaskStopError } from '@canopy/core-runtime/node/agent/session';
import { isCoworkRoot } from './chat-turn-instructions';
import {
  agentVersionOf,
  notePluginPicks,
  noteRefusedForWork,
  pluginListUserOf,
  pluginPicksOf,
  usesOthersServerValues,
  type DaemonClaudeLiveSettings,
} from './chat-turn-session-reuse';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  daemonPromptSuggestionsWanted,
  endDaemonPromptSuggestionWait,
} from './agent-claude-suggestions';
import { ClaudeSecretAccess } from './agent-claude-secret-access';
import {
  closeAmbientToAgents,
  daemonSecretHiding,
} from './agent-secret-turn-guard';
import { registerDaemonAgentSessionEnder } from './agent-worktree-closing';
import {
  runsWithoutSecrets,
  turnSecretToolsOf,
} from './agent-secret-turn-tools';
import {
  claudeStartedMessage,
  claudeResultEnds,
  ClaudeLiveWork,
  DAEMON_BOT_WORK_HAS_OLD_SETTINGS,
  DAEMON_CLAUDE_KEPT_CHECK_MS,
  DAEMON_WORK_IN_OTHER_CLAUDE_FOLDER,
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
  type DaemonClaudeKeptEndReason,
  type KeptClaudeAgent,
  type KeptClaudeChat,
  noticeDaemonClaudeWorkEnded,
  type WorkerAgentApprovalMode,
} from './agent-claude-kept-sessions';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import {
  type ClaudeLeftOutNotices,
  createClaudeSettingsNotice,
} from './claude-left-out-notices';
import { createClaudeSessionSettings } from '@canopy/core-runtime/node/agent/agent-settings';
import { claudeCodeMcpSignInsDone } from './claude-code-mcp-sign-in';
import { projectEnvironmentDigest } from './agent-turn-environment';

export const DAEMON_CLAUDE_PLUGIN_SESSION_IDLE_MS = 10 * 60_000;

export const DAEMON_CLAUDE_PLUGINS_REFUSED =
  "This chat's plugins can't be loaded on the daemon agent host.";

export const DAEMON_CLAUDE_MCP_SERVERS_CHANGED =
  "This chat's MCP servers have to connect again, and its background work is still running. Stop that work or wait for it, then send your message again.";

type ClaudeHarness = NonNullable<DaemonAgentHostServeOptions['claudeHarness']>;
type RunInput = Omit<Parameters<ClaudeHarness['run']>[0], 'isolation'>;
type Outcome = Awaited<ReturnType<ClaudeHarness['run']>>;
type AgentSession = ReturnType<AgentProvider['createSession']>;

export interface DaemonClaudePluginSessionsOptions extends DaemonClaudeTurnHarnessOptions {
  readonly pluginRoots: readonly string[];
  readonly skillRoots?: readonly string[];
  readonly storedSession?: DaemonClaudePluginInputs['storedSession'];
  readonly savedApproval?: DaemonClaudePluginInputs['savedApproval'];
  readonly mcpServers?: DaemonClaudePluginInputs['mcpServers'];
  readonly leftOutMarks?: DaemonClaudePluginInputs['leftOutMarks'];
  readonly signal: AbortSignal;
  readonly idleMs?: number;
}

export interface DaemonClaudePluginSessions {
  prepare(
    params: WorkerAgentTurnRunParams,
    plugins: unknown,
    signal: AbortSignal,
  ): Promise<string | null>;
  run(input: RunInput): Promise<Outcome>;
  holds(params: Pick<WorkerAgentTurnRunParams, 'scope'>): boolean;
  release(
    params: Pick<WorkerAgentTurnRunParams, 'scope'>,
  ): Promise<string | null>;
  close(): Promise<void>;
}

interface CurrentTurn {
  readonly host: DaemonClaudeHostTurn;
  readonly waits: DaemonAgentTurnWaits | undefined;
  readonly signal: AbortSignal;
  readonly onEvent: (data: unknown) => void;
  readonly settle: (outcome: Outcome) => void;
  readonly approvals: DaemonApprovalTurn;
  readonly toolTurn: DaemonToolTurn;
  readonly delegation: DaemonClaudeDelegation | undefined;
}

type TurnStarter = ReturnType<typeof ordinaryTurnStarter>;

function sharedStarter(earlier: TurnStarter, newest: TurnStarter): TurnStarter {
  if (!earlier || !newest) return undefined;
  let settled: DaemonTurnStarter | undefined;
  return async () => {
    const before = settled ?? (await earlier());
    if (before === 'ordinary' || before === 'bot') settled = before;
    return before === 'bot' || before === 'unknown'
      ? before
      : joinedStarter([before, await newest()]);
  };
}

interface HeldSession {
  readonly chatKey: string;
  readonly isolation: PluginCapableSessionIsolation;
  readonly mcp: DaemonTurnMcp | undefined;
  readonly releaseMcp: (() => void) | undefined;
  readonly slot: Promise<boolean>;
  readonly free: (tornDown: boolean) => void;
  readonly ended: AbortController;
  prepared: string | undefined;
  unlistenPrepared: (() => void) | undefined;
  running: boolean;
  current: CurrentTurn | undefined;
  idleRunId: string | undefined;
  acceptedRunId: string | undefined;
  lastHost: DaemonClaudeHostTurn | undefined;
  preferences: PreferencesData | undefined;
  agent: AgentSession | undefined;
  mode: DaemonClaudeTurnMode | undefined;
  runsSkillCommands: (() => boolean) | undefined;
  leftOut: ClaudeLeftOutNotices | undefined;
  workStarter: TurnStarter;
  workGate: ProjectTurnGate | undefined;
  workMessages: readonly string[];
  botTurn: ReturnType<typeof botTurnOf>;
  config: string | undefined;
  providerSessionId: string | undefined;
  registration: DaemonTurnToolRegistration | undefined;
  readonly appToolGrants: DaemonAppToolGrants;
  readonly botToolGrants: DaemonToolGrants<WorkerAgentBotTool>;
  idle: ReturnType<typeof setTimeout> | undefined;
  agentEnding: Promise<boolean> | undefined;
  stopping: Promise<true> | undefined;
  followUps: ClaudeFollowUps | undefined;
  route: ((data: unknown) => void) | undefined;
  lease: DaemonTurnLeaseHold | undefined;
  leaseLost: boolean;
  leaseCheck: ReturnType<typeof setInterval> | undefined;
  closing: Promise<void> | undefined;
}

export type DaemonClaudePlanIsolation = PluginCapableSessionIsolation;

export async function daemonClaudePlanIsolation(
  list: readonly unknown[],
  { roots, skillRoots }: Pick<DaemonClaudePluginInputs, 'roots' | 'skillRoots'>,
  mcp?: DaemonTurnMcp,
): Promise<DaemonClaudePlanIsolation | string> {
  try {
    const checked = await validatePluginCapableList(
      list,
      roots,
      skillRoots,
      pluginListUserOf(list),
    );
    const isolation = createPluginCapableSession(checked, mcp);
    notePluginPicks(
      isolation,
      pluginPicksOf(list) ?? checked.plugins.map(({ id }) => id),
      agentVersionOf(list),
    );
    return isolation;
  } catch (error) {
    if (!(error instanceof PluginCapableListRefusedError)) throw error;
    return DAEMON_CLAUDE_PLUGINS_REFUSED;
  }
}

function losesServer(
  before: DaemonTurnMcp | undefined,
  after: DaemonTurnMcp | undefined,
): boolean {
  const kept = new Set(after?.servers.map((server) => JSON.stringify(server)));
  return (before?.servers ?? []).some(
    (server) => !kept.has(JSON.stringify(server)),
  );
}

function onlyMissesServers(
  before: DaemonTurnMcp | undefined,
  after: DaemonTurnMcp | undefined,
  leftOut: ReadonlySet<string> | undefined,
): boolean {
  if (leftOut === undefined || losesServer(after, before)) return false;
  const kept = new Set(after?.servers.map((server) => JSON.stringify(server)));
  return (before?.servers ?? []).every((server) => {
    const mark = before?.marks?.get(server.name);
    return (
      kept.has(JSON.stringify(server)) ||
      (mark !== undefined && leftOut.has(mark))
    );
  });
}

function serverValuesOf({
  homeMcpVariables = {},
  ownServerVariables = {},
}: {
  readonly homeMcpVariables?: Readonly<Record<string, string>>;
  readonly ownServerVariables?: Readonly<Record<string, string>>;
}): Pick<DaemonClaudeLiveSettings, 'serverValuesFrom'> {
  if (Object.keys(ownServerVariables).length > 0)
    return { serverValuesFrom: 'schedule' };
  return Object.keys(homeMcpVariables).length > 0
    ? { serverValuesFrom: 'person' }
    : {};
}

function chatKeyOf(params: Pick<WorkerAgentTurnRunParams, 'scope'>): string {
  return JSON.stringify(params.scope);
}

const KEPT_PLUGIN_SESSION = 'plugin-session';
const liveWork = new WeakMap<object, ClaudeLiveWork>();
const keptPorts = new WeakMap<object, KeptClaudeAgent>();
const endWithScopedTurn = new WeakSet<object>();
const liveModes = new WeakMap<AgentSession, WorkerAgentApprovalMode>();
const followers = new WeakMap<AgentSession, () => Promise<void>>();

const spawnAccounts = new WeakMap<object, string | undefined>();
const pluginIdsOf = new WeakMap<object, readonly string[]>();
const chosenPicksOf = new WeakMap<object, readonly string[]>();
const chosenAgentOf = new WeakMap<object, string | undefined>();
const liveSettingsOf = new WeakMap<object, DaemonClaudeLiveSettings>();
const secretAccessOf = new WeakMap<object, ClaudeSecretAccess>();

const REOPEN_CHECK_MS = 1_000;

async function changeApprovalMode(
  agent: AgentSession,
  change: () => Promise<void>,
  mode: () => WorkerAgentApprovalMode,
): Promise<void> {
  if (!liveModes.delete(agent)) throw new Error('No confirmed approval mode.');
  await change();
  liveModes.set(agent, mode());
}

function configChangeReason(
  before: string | undefined,
  after: string,
): DaemonClaudeKeptEndReason {
  let old: unknown;
  let now: unknown;
  try {
    old = before === undefined ? undefined : JSON.parse(before);
    now = JSON.parse(after);
  } catch {
    return 'settings';
  }
  if (!Array.isArray(old) || !Array.isArray(now)) return 'settings';
  const differs = (index: number): boolean =>
    JSON.stringify(old[index]) !== JSON.stringify(now[index]);
  if (PAYER_POSITIONS.some(differs)) return 'payer';
  if (ACCOUNT_POSITIONS.some(differs) || differs(CUSTODY_POSITION))
    return 'account';
  if (MOD_POSITIONS.some(differs)) return 'plugins';
  return 'settings';
}

const suggestionTurns = new WeakMap<
  object,
  { readonly turnUserMessageId: string; readonly wanted: boolean }
>();
function configDifferences(
  before: string | undefined,
  after: string,
): number[] | undefined {
  try {
    const old: unknown = before === undefined ? undefined : JSON.parse(before);
    const now: unknown = JSON.parse(after);
    if (!Array.isArray(old) || !Array.isArray(now)) return undefined;
    const length = Math.max(old.length, now.length);
    return Array.from({ length }, (_, index) => index).filter(
      (index) => JSON.stringify(old[index]) !== JSON.stringify(now[index]),
    );
  } catch {
    return undefined;
  }
}

const PROMPT_POSITION = 3;
const ACCOUNT_POSITIONS: readonly number[] = [4, 5];
const MOD_POSITIONS: readonly number[] = [6, 7, 8, 9];
const WORK_PLACE_POSITION = 13;
const PAYER_POSITIONS: readonly number[] = [11, 12, WORK_PLACE_POSITION];
const PROJECT_ACCESS_POSITION = 14;
const PROJECT_VALUES_POSITION = 15;
const SECRETS_POSITION = 16;
const MCP_SIGN_INS_POSITION = 17;
const DEFERRED_POSITIONS: readonly number[] = [
  PROMPT_POSITION,
  ...MOD_POSITIONS,
  PROJECT_VALUES_POSITION,
  MCP_SIGN_INS_POSITION,
];
const CUSTODY_POSITION = 18;

function wasScoped(config: string | undefined): boolean {
  try {
    const key: unknown = config === undefined ? undefined : JSON.parse(config);
    return !Array.isArray(key) || key[PROJECT_ACCESS_POSITION] === false;
  } catch {
    return true;
  }
}

function withMovedModel(before: string, model: string | null): string {
  try {
    const key: unknown = JSON.parse(before);
    if (!Array.isArray(key)) return before;
    const moved: unknown[] = [...(key as unknown[])];
    moved[1] = model;
    return JSON.stringify(moved);
  } catch {
    return before;
  }
}

const sessionHosts = new WeakMap<object, DaemonClaudeHostTurn>();
const BETWEEN_TURNS = AbortSignal.abort();

function keptChatOfKey(chatKey: string): KeptClaudeChat {
  const scope = JSON.parse(chatKey) as WorkerAgentTurnRunParams['scope'];
  return keptClaudeChatOf(scope);
}

export function createDaemonClaudePluginSessions(
  options: DaemonClaudePluginSessionsOptions,
): DaemonClaudePluginSessions {
  const teardownMs =
    options.deadlines?.teardownMs ?? DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS;
  const waitMs = options.deadlines?.waitMs ?? DAEMON_CLAUDE_TEARDOWN_WAIT_MS;
  const idleMs = options.idleMs ?? DAEMON_CLAUDE_PLUGIN_SESSION_IDLE_MS;
  const records =
    options.records && createDaemonClaudeTurnRecords(options.records);
  const sessions = new Map<string, HeldSession>();
  const prepared = new Map<string, HeldSession>();
  const closings = new Set<Promise<void>>();
  let closed = options.signal.aborted;
  let closedAll: Promise<void> | undefined;

  const endAgent = (held: HeldSession): Promise<boolean> => {
    const agent = held.agent;
    held.agent = undefined;
    const lease = held.lease;
    held.lease = undefined;
    clearInterval(held.leaseCheck);
    held.leaseCheck = undefined;
    liveWork.delete(held);
    held.idleRunId = undefined;
    held.acceptedRunId = undefined;
    held.followUps?.letGo();
    held.followUps = undefined;
    held.route = undefined;
    held.config = undefined;
    const teardown = agent
      ? Promise.resolve()
          .then(() => agent.destroy())
          .catch(() => undefined)
      : undefined;
    releaseLeaseAfter(lease, teardown ?? Promise.resolve(), teardownMs);
    return shared.tornDownBy(teardown, teardownMs);
  };

  const track = <T>(teardown: Promise<T>): Promise<T> => {
    const settled = teardown.then(() => undefined);
    closings.add(settled);
    void settled.finally(() => closings.delete(settled));
    return teardown;
  };

  const interruptAgent = (
    held: HeldSession,
    agent: AgentSession,
  ): ReturnType<typeof interruptClaudeSessionForStop> => {
    const stop = interruptClaudeSessionForStop(agent);
    const endDisposed = (): void => {
      if (held.agent !== agent || agent.isDisposed?.() !== true) return;
      if (liveWork.get(held)?.background())
        noticeDaemonClaudeWorkEnded(keptChatOfKey(held.chatKey), 'no-answer');
      void end(held);
    };
    void stop.then(endDisposed, endDisposed);
    const stopping = Promise.allSettled([held.stopping, stop]).then(
      () => true as const,
    );
    held.stopping = stopping;
    void stopping.then(() => {
      if (held.stopping === stopping) held.stopping = undefined;
    });
    return stop;
  };

  const retireUnusable = (held: HeldSession): void => {
    const agent = held.agent;
    if (!agent) return;
    const chat = keptChatOfKey(held.chatKey);
    const holder = daemonClaudeKeptSessions();
    const port = keptPorts.get(agent);
    if (liveModes.has(agent)) {
      if (port?.isAlive?.() !== false) return;
    } else if (
      liveWork.get(held)?.live() ||
      (holder.isOwnAgent(chat, port) && holder.hasLiveWork(chat))
    )
      noticeDaemonClaudeWorkEnded(chat, 'approval-unknown');
    if (port) holder.release(chat, port);
    held.registration?.close();
    held.registration = undefined;
    held.agentEnding = track(endAgent(held));
  };

  const busy = (held: HeldSession): boolean =>
    held.prepared !== undefined ||
    held.running ||
    held.current !== undefined ||
    daemonClaudeKeptSessions().wakeRunning(keptChatOfKey(held.chatKey));

  const end = (
    held: HeldSession,
    reason?: DaemonClaudeKeptEndReason,
  ): Promise<void> => {
    if (held.closing) return held.closing;
    const keptChat = keptChatOfKey(held.chatKey);
    const holder = daemonClaudeKeptSessions();
    const ownsEntry =
      held.agent !== undefined &&
      holder.isOwnAgent(keptChat, keptPorts.get(held.agent));
    if (
      reason &&
      (!ownsEntry || endWithScopedTurn.has(held)) &&
      liveWork.get(held)?.live()
    )
      noticeDaemonClaudeWorkEnded(keptChat, reason);
    clearTimeout(held.idle);
    held.idle = undefined;
    if (sessions.get(held.chatKey) === held) sessions.delete(held.chatKey);
    if (held.prepared !== undefined) prepared.delete(held.prepared);
    held.prepared = undefined;
    held.unlistenPrepared?.();
    held.unlistenPrepared = undefined;
    const current = held.current;
    held.current = undefined;
    if (reason === 'lease') held.leaseLost = true;
    current?.settle('failed');
    held.ended.abort();
    if (ownsEntry && endWithScopedTurn.has(held)) {
      const port = held.agent ? keptPorts.get(held.agent) : undefined;
      if (port) holder.release(keptChat, port);
    } else if (ownsEntry)
      void holder.end(keptChat, reason).catch(() => undefined);
    held.registration?.close();
    held.registration = undefined;
    const ending = held.agentEnding ?? Promise.resolve(true);
    const closing = track(
      Promise.all([ending, endAgent(held)]).then(([before, now]) =>
        held.free(before && now),
      ),
    );
    if (held.releaseMcp) void closing.finally(held.releaseMcp);
    held.closing = closing;
    return closing;
  };

  const watchLease = (held: HeldSession, agent: AgentSession): void => {
    if (!held.lease) return;
    held.leaseCheck = setInterval(() => {
      if (
        held.agent === agent &&
        !busy(held) &&
        agent.isDisposed?.() === true &&
        !daemonClaudeKeptSessions().isKept(keptChatOfKey(held.chatKey))
      )
        retireUnusable(held);
    }, DAEMON_CLAUDE_KEPT_CHECK_MS);
    held.leaseCheck.unref?.();
    held.lease.onLost(() => {
      if (held.agent === agent) void end(held, 'lease');
    });
  };

  const answersOthersWork = (held: HeldSession): boolean => {
    const { chatId, ...scope } = keptChatOfKey(held.chatKey);
    return daemonClaudeKeptSessions()
      .busyChats(scope)
      .some(
        (chat) =>
          chat.chatId === chatId && (chat.wakeRunning || chat.answerPending),
      );
  };

  const closedFiles = new WeakMap<
    HeldSession,
    { leftWork: boolean; timer?: ReturnType<typeof setTimeout> }
  >();
  const reopenForPersonsWork = (held: HeldSession): void => {
    const access = secretAccessOf.get(held);
    if (!held.agent || !access) return;
    const before = closedFiles.get(held);
    clearTimeout(before?.timer);
    const watch: NonNullable<ReturnType<typeof closedFiles.get>> = {
      leftWork: before?.leftWork === true,
    };
    closedFiles.set(held, watch);
    let quiet = false;
    const isOver = (): boolean => {
      if (
        closedFiles.get(held) !== watch ||
        held.closing ||
        secretAccessOf.get(held) !== access ||
        !access.isClosedToPersonsWork()
      )
        return true;
      const wasQuiet = quiet;
      quiet = false;
      if (access.runsOthersWork()) watch.leftWork = true;
      else if (!held.prepared && !held.running && !held.current) {
        quiet = !answersOthersWork(held);
        if (
          (!watch.leftWork || (quiet && wasQuiet)) &&
          access.openForPerson()
        ) {
          void closeAmbientToAgents(
            options.secrets,
            keptChatOfKey(held.chatKey),
            false,
          );
          return true;
        }
      }
      return false;
    };
    const check = (): void => {
      if (isOver()) {
        if (closedFiles.get(held) === watch) closedFiles.delete(held);
        return;
      }
      watch.timer = setTimeout(check, REOPEN_CHECK_MS);
      watch.timer.unref?.();
    };
    if (held.stopping) void held.stopping.then(check);
    else check();
  };

  const armIdle = (held: HeldSession): void => {
    clearTimeout(held.idle);
    held.idle = undefined;
    if (closed || held.closing || busy(held)) return;
    if (daemonClaudeKeptSessions().isKept(keptChatOfKey(held.chatKey))) return;
    held.idle = setTimeout(() => void end(held), idleMs);
    held.idle.unref?.();
  };

  const worksOn = (held: HeldSession): boolean =>
    liveWork.get(held)?.live() === true ||
    daemonClaudeKeptSessions().hasLiveWork(keptChatOfKey(held.chatKey));

  const leaveUntaken = (held: HeldSession): void => {
    if (held.agent) return armIdle(held);
    endWithScopedTurn.add(held);
    void end(held);
  };

  const unregister = registerDaemonAgentSessionEnder((ends) =>
    Promise.all(
      [...sessions.values()]
        .filter((held) =>
          ends(keptChatOfKey(held.chatKey), busy(held) || worksOn(held)),
        )
        .map((held) => end(held)),
    ),
  );

  const close = (): Promise<void> => {
    closed = true;
    if (closedAll) return closedAll;
    unregister();
    void daemonClaudeKeptSessions()
      .close()
      .catch(() => undefined);
    for (const held of [...sessions.values()]) void end(held);
    closedAll = Promise.all([...closings]).then(() => undefined);
    return closedAll;
  };
  options.signal.addEventListener('abort', () => void close(), { once: true });

  const hold = (
    chatKey: string,
    scope: WorkerAgentTurnRunParams['scope'],
    isolation: PluginCapableSessionIsolation,
    mcp: DaemonTurnMcp | undefined,
  ): HeldSession => {
    let free: (tornDown: boolean) => void = () => undefined;
    const slot = new Promise<boolean>((done) => {
      free = done;
    });
    shared.chatSlots.set(chatKey, slot);
    void slot.then(() => {
      if (shared.chatSlots.get(chatKey) === slot)
        shared.chatSlots.delete(chatKey);
    });
    const held: HeldSession = {
      chatKey,
      isolation,
      mcp,
      releaseMcp: mcp?.hold(),
      slot,
      free,
      ended: new AbortController(),
      prepared: undefined,
      unlistenPrepared: undefined,
      running: false,
      current: undefined,
      idleRunId: undefined,
      acceptedRunId: undefined,
      lastHost: undefined,
      preferences: undefined,
      agent: undefined,
      mode: undefined,
      runsSkillCommands: undefined,
      leftOut: undefined,
      workStarter: undefined,
      workGate: undefined,
      workMessages: [],
      botTurn: undefined,
      config: undefined,
      providerSessionId: undefined,
      registration: undefined,
      appToolGrants: createDaemonAppToolGrants({
        serverName:
          options.routes.serverNameFor?.(scope) ?? options.toolsNamespace,
        turn: () => (held.closing ? undefined : held.current?.toolTurn),
        mode: () => held.mode?.current() ?? 'ask',
      }),
      botToolGrants: createDaemonToolGrants(
        botTurnToolNames(options.toolsNamespace),
        {
          turn: () => (held.closing ? undefined : held.current?.toolTurn),
          mode: () => held.mode?.current() ?? 'ask',
        },
      ),
      idle: undefined,
      agentEnding: undefined,
      stopping: undefined,
      followUps: undefined,
      route: undefined,
      lease: undefined,
      leaseLost: false,
      leaseCheck: undefined,
      closing: undefined,
    };
    sessions.set(chatKey, held);
    return held;
  };

  return {
    async prepare(params, plugins, signal) {
      const refusal = shared.turnRefusal(params, {
        routes: options.routes,
        agentCustody: shared.turnCustody(options, params.turnRunId),
      });
      if (refusal) return refusal;
      if (closed || shared.harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      const chatKey = chatKeyOf(params);
      void endDaemonPromptSuggestionWait(keptChatOfKey(chatKey));
      let list: Awaited<ReturnType<typeof validatePluginCapableList>>;
      try {
        list = await validatePluginCapableList(
          plugins,
          options.pluginRoots,
          options.skillRoots,
          pluginListUserOf(plugins),
        );
      } catch (error) {
        if (!(error instanceof PluginCapableListRefusedError)) throw error;
        const stale = sessions.get(chatKey);
        if (stale) void end(stale, 'plugins-refused');
        return DAEMON_CLAUDE_PLUGINS_REFUSED;
      }
      if (closed || shared.harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      if (signal.aborted) return DAEMON_CLAUDE_CHAT_BUSY;
      const stopped = sessions.get(chatKey);
      const stopping = stopped?.stopping;
      if (stopped && stopping) {
        const isOver = await shared.untilAborted(
          () => stopping,
          signal,
          teardownMs,
        );
        if (signal.aborted) return DAEMON_CLAUDE_CHAT_BUSY;
        if (!isOver)
          await end(
            stopped,
            liveWork.get(stopped)?.background() ? 'no-answer' : undefined,
          );
        if (closed || shared.harnessStopped())
          return DAEMON_CLAUDE_HOST_STOPPED;
      }
      let held = sessions.get(chatKey);
      if (held && busy(held)) return DAEMON_CLAUDE_CHAT_BUSY;
      if (held?.followUps?.mayBeReadLater() === true && !worksOn(held)) {
        await end(held);
        held = undefined;
      }
      const scoped = isDaemonScopedRun(params.turnRunId);
      if (
        scoped &&
        (held
          ? worksOn(held)
          : daemonClaudeKeptSessions().hasLiveWork(keptChatOfKey(chatKey)))
      )
        return DAEMON_CLAUDE_CHAT_BUSY;
      const mcp = options.mcpServers?.(params.turnRunId);
      const otherServers =
        held !== undefined && (held.mcp?.digest ?? '') !== (mcp?.digest ?? '');
      if (
        held &&
        (otherServers || held.isolation.plugins.digest !== list.digest)
      ) {
        const keptHere = daemonClaudeKeptSessions();
        const ids = (plugins as readonly { readonly id?: unknown }[]).flatMap(
          ({ id }) => (typeof id === 'string' ? [id] : []),
        );
        const loaded = pluginIdsOf.get(held) ?? [];
        const sameIds =
          ids.length === loaded.length &&
          ids.every((id) => loaded.includes(id));
        const chat = keptChatOfKey(chatKey);
        const workRuns = keptHere.hasLiveWork(chat);
        const working = held;
        const refuseForWork = (refusal: string): string => {
          if (params.launch)
            noteRefusedForWork(params.turnRunId, {
              ...chat,
              messageId: params.launch.prompt.messageId,
              workRuns: () =>
                sessions.get(chatKey) === working && keptHere.hasLiveWork(chat),
            });
          return refusal;
        };
        const onlyMissesPicks =
          workRuns &&
          held.isolation.plugins.digest === list.digest &&
          onlyMissesServers(
            held.mcp,
            mcp,
            options.leftOutMarks?.(params.turnRunId),
          );
        if (workRuns && !onlyMissesPicks && losesServer(held.mcp, mcp))
          return refuseForWork(DAEMON_CLAUDE_MCP_SERVERS_CHANGED);
        if (
          !onlyMissesPicks &&
          !keptHere.isLiveRun(params.turnRunId) &&
          !(workRuns && sameIds && !otherServers)
        ) {
          if (workRuns) return refuseForWork(DAEMON_CLAUDE_CHAT_BUSY);
          await end(held, 'plugins');
          held = undefined;
        }
      }
      if (!held) {
        const previous = shared.chatSlots.get(chatKey);
        const tornDown = previous
          ? await shared.untilAborted(() => previous, signal, waitMs)
          : true;
        if (closed || shared.harnessStopped() || tornDown === false)
          return DAEMON_CLAUDE_HOST_STOPPED;
        const current = shared.chatSlots.get(chatKey);
        if (
          tornDown === null ||
          signal.aborted ||
          (current !== undefined && current !== previous) ||
          sessions.has(chatKey) ||
          prepared.has(params.turnRunId)
        )
          return DAEMON_CLAUDE_CHAT_BUSY;
        held = hold(
          chatKey,
          params.scope,
          createPluginCapableSession(list, mcp),
          mcp,
        );
        pluginIdsOf.set(
          held,
          (plugins as readonly { readonly id?: unknown }[]).flatMap(({ id }) =>
            typeof id === 'string' ? [id] : [],
          ),
        );
      }
      if (prepared.has(params.turnRunId)) return DAEMON_CLAUDE_CHAT_BUSY;
      clearTimeout(held.idle);
      held.idle = undefined;
      held.prepared = params.turnRunId;
      prepared.set(params.turnRunId, held);
      const taken = held;
      const picks = pluginPicksOf(plugins);
      chosenAgentOf.set(taken, agentVersionOf(plugins));
      if (picks) {
        chosenPicksOf.set(taken, picks);
        const settings = liveSettingsOf.get(taken);
        if (settings && taken.isolation.plugins.digest === list.digest)
          liveSettingsOf.set(taken, { ...settings, pluginIds: picks });
      }
      const unprepare = (): void => {
        taken.unlistenPrepared = undefined;
        if (prepared.get(params.turnRunId) !== taken) return;
        prepared.delete(params.turnRunId);
        taken.prepared = undefined;
        if (scoped) leaveUntaken(taken);
        else if (!taken.agent) void end(taken);
        else armIdle(taken);
      };
      signal.addEventListener('abort', unprepare, { once: true });
      taken.unlistenPrepared = (): void =>
        signal.removeEventListener('abort', unprepare);
      return null;
    },

    async run({
      params,
      session,
      claudeRouting,
      signal,
      emit,
      accepted,
      bindSteering,
      stopping,
      waits,
      delegation: delegationPort,
    }) {
      const held = prepared.get(params.turnRunId);
      if (!held || held.prepared !== params.turnRunId) return 'failed';
      prepared.delete(params.turnRunId);
      held.prepared = undefined;
      held.running = true;
      const scoped = isDaemonScopedRun(params.turnRunId);
      held.unlistenPrepared?.();
      held.unlistenPrepared = undefined;
      clearTimeout(held.idle);
      held.idle = undefined;
      const { launch } = params;
      let sender: RequestSender =
        senderWithoutSecrets(params.turnRunId) ?? 'person';
      let byOther = sender !== 'person';
      const custody = shared.turnCustody(options, params.turnRunId);
      const serviceLogin = options.serviceLogin?.(params.turnRunId);
      const resumed = held.providerSessionId;
      const resume = session.providerSessionId;
      if (
        closed ||
        !launch ||
        !claudeRouting ||
        !isPluginFreeClaudeTurn(params) ||
        resume !== launch.session.providerSessionId ||
        (resume !== null && resume !== resumed && !options.storedSession) ||
        !isAdmittedClaudeSession(launch.session) ||
        launch.mode.planMode === true ||
        launch.prompt.blocks.some((block) => block.type !== 'text')
      ) {
        held.running = false;
        if (scoped) {
          leaveUntaken(held);
          return 'failed';
        }
        const chat = keptChatOfKey(held.chatKey);
        const holder = daemonClaudeKeptSessions();
        if (
          held.agent &&
          holder.isOwnAgent(chat, keptPorts.get(held.agent)) &&
          holder.isKept(chat) &&
          (holder.hasLiveWork(chat) ||
            launch?.prompt.blocks.some((block) => block.type !== 'text'))
        )
          return 'failed';
        void end(held, launch?.mode.planMode === true ? 'plan' : 'new-session');
        return 'failed';
      }
      let outcome: Outcome = 'failed';
      let payerLost = false;
      let refused: DaemonAgentTurnRefusedError | undefined;
      try {
        outcome = await runTurn(held);
        if (held.leaseLost && outcome === 'failed') outcome = 'cancelled';
      } catch (error) {
        if (error instanceof DaemonAgentTurnRefusedError) refused = error;
        outcome = 'failed';
      }
      const report = (): Outcome => {
        if (refused) throw refused;
        if (payerLost)
          throw new DaemonAgentTurnRefusedError(DAEMON_TURN_PAYER_LOST_MESSAGE);
        return outcome;
      };
      held.running = false;
      if (byOther) reopenForPersonsWork(held);
      if (scoped && !endWithScopedTurn.has(held)) {
        leaveUntaken(held);
        return report();
      }
      const chat = keptChatOfKey(held.chatKey);
      const holder = daemonClaudeKeptSessions();
      if (
        !scoped &&
        held.agent &&
        holder.isOwnAgent(chat, keptPorts.get(held.agent)) &&
        holder.isKept(chat)
      )
        return report();
      const readsLate =
        !signal.aborted &&
        held.followUps?.mayBeReadLater() === true &&
        held.agent?.isDisposed?.() !== true;
      if (
        !scoped &&
        (outcome === 'completed' || readsLate) &&
        !held.closing &&
        !closed
      ) {
        armIdle(held);
      } else {
        void end(held);
      }
      return report();

      function keepWork(
        owner: HeldSession,
        afterTurnRunId: string,
        {
          stopped = false,
          late = false,
          answersInput = false,
          accepted = true,
        }: {
          stopped?: boolean;
          late?: boolean;
          answersInput?: boolean;
          accepted?: boolean;
        } = {},
      ): void {
        const agent = owner.agent;
        if (!agent) return;
        const port = keptPorts.get(agent);
        if (!port) return;
        const work = liveWork.get(owner);
        const chat = keptChatOfKey(owner.chatKey);
        const holder = daemonClaudeKeptSessions();
        const returningWork =
          !accepted &&
          holder.isOwnAgent(chat, port) &&
          holder.hasLiveWork(chat);
        if (
          scoped ||
          !work ||
          (!work.live() && !returningWork && !answersInput) ||
          owner.closing ||
          closed ||
          agent.isDisposed?.() === true
        ) {
          holder.release(chat, port);
          return;
        }
        clearTimeout(owner.idle);
        owner.idle = undefined;
        owner.idleRunId = undefined;
        holder.keep(chat, port, {
          afterTurnRunId: accepted
            ? afterTurnRunId
            : (owner.acceptedRunId ?? afterTurnRunId),
          unaccepted: !accepted,
          launchKey: KEPT_PLUGIN_SESSION,
          approvalMode: liveModes.get(agent),
          ...(late && {
            savedMode: async (): Promise<WorkerAgentApprovalMode | undefined> =>
              options.savedApproval?.(params.scope),
          }),
          work,
          stopped,
          account: spawnAccounts.get(owner),
          leased: owner.lease !== undefined,
          ...(liveSettingsOf.has(owner) && {
            settings: liveSettingsOf.get(owner),
          }),
        });
      }

      async function runTurn(owner: HeldSession): Promise<Outcome> {
        if (!launch || !claudeRouting) return 'failed';
        const cwd = await shared.untilAborted(
          () =>
            options
              .resolveCwd(params.scope, launch.cwdRootId)
              .then((root) => verifiedCwd(root)),
          signal,
        );
        if (!cwd || signal.aborted) return 'failed';
        const read = await shared.untilAborted(
          () => options.readPreferences(),
          signal,
        );
        if (!read || signal.aborted || owner.closing) return 'failed';
        const turnEnv = await shared.turnEnv(options, params, cwd, signal);
        if (!turnEnv || signal.aborted || owner.closing) return 'failed';
        const { projectEnv, homeMcpVariables, ownServerVariables } = turnEnv;
        if (scoped && worksOn(owner)) return 'failed';
        const model = params.model ?? launch.model.selectedModelId;
        const payer = claudeTurnPayer(options, params, launch);
        if (!payer) {
          payerLost = true;
          return 'failed';
        }
        const mode = shared.turnMode(options, params, launch);
        const delegation = await openClaudeDelegation(
          delegationPort,
          params,
          signal,
        );
        if (signal.aborted || owner.closing) return 'failed';
        if (scoped && worksOn(owner)) return 'failed';
        const instructions = withDelegationGuidance(
          launch.instructions,
          delegation,
        );
        const withoutSecrets = !byOther && runsWithoutSecrets(params.turnRunId);
        const allowedServers = turnEnv.sentByPerson
          ? shared.projectServerAdmissionsIn(cwd, {
              serverAdmissions: read.claudeProjectServerAdmissions,
            })
          : [];
        const config = JSON.stringify([
          cwd,
          model,
          launch.model.thinkingLevel,
          instructions.systemPromptAppend,
          payer.leasedRoute
            ? null
            : (launch.routing?.nativeAccountChangedAtMs ?? null),
          payer.leasedRoute ? null : (launch.routing?.userCredential ?? null),
          launch.routing?.modAdmission,
          launch.routing?.modSurface,
          read.claudeModsDisabled,
          read.claudeModAdmissions,
          launch.capabilities.deferredToolsAllowed === true,
          payer.route,
          payer.leaseId ?? null,
          payer.claudeFolder
            ? [
                payer.workContext,
                payer.claudeFolder.path,
                payer.claudeFolder.identity,
                payer.leasedRoute
                  ? null
                  : daemonClaudeAccountNow(payer.claudeFolder.path),
              ]
            : payer.workContext,
          !scoped && (allowedServers.length > 0 ? allowedServers : true),
          projectEnvironmentDigest({
            ...homeMcpVariables,
            ...projectEnv,
            ...(ownServerVariables && {
              'own-servers': projectEnvironmentDigest(ownServerVariables),
            }),
          }),
          withoutSecrets,
          claudeCodeMcpSignInsDone(),
          ...(custody === options.agentCustody
            ? []
            : [[custody, serviceLogin]]),
        ]);
        const ownChat = keptChatOfKey(owner.chatKey);
        const keptNow = daemonClaudeKeptSessions();
        if (keptNow.wakeRunning(ownChat)) return 'failed';
        retireUnusable(owner);
        const workRuns =
          liveWork.get(owner)?.live() === true || keptNow.hasLiveWork(ownChat);
        const access = owner.agent && secretAccessOf.get(owner);
        if (
          !byOther &&
          !withoutSecrets &&
          access?.staysApartFrom(sender) === true &&
          joinWithoutSecrets(params.turnRunId)
        ) {
          sender = 'unclear';
          byOther = true;
        }
        const getsNoSecrets =
          withoutSecrets ||
          (byOther && options.secrets?.guard.heldSince(Date.now()) === true);
        const staysApart =
          !withoutSecrets && access?.staysApartFrom(sender) === true;
        if (access && !withoutSecrets && !staysApart) {
          if (byOther) access.close();
          if (byOther || access.openForPerson())
            await closeAmbientToAgents(options.secrets, ownChat, byOther);
          if (signal.aborted || owner.closing) return 'failed';
        }
        const differences = configDifferences(owner.config, config);
        const bot = isBotProjectId(params.scope.workspaceId);
        if (
          owner.agent &&
          workRuns &&
          (payer.claudeFolder ?? liveSettingsOf.get(owner)?.claudeFolder) &&
          differences?.includes(WORK_PLACE_POSITION) !== false
        )
          throw new DaemonAgentTurnRefusedError(
            DAEMON_WORK_IN_OTHER_CLAUDE_FOLDER,
          );
        if (
          bot &&
          owner.agent &&
          workRuns &&
          liveSettingsOf.get(owner)?.forPerson !== turnEnv.fromPerson
        )
          throw new DaemonAgentTurnRefusedError(
            DAEMON_BOT_WORK_HAS_OLD_SETTINGS,
          );
        const keepsAccess =
          turnEnv.sentByPerson && !scoped && !wasScoped(owner.config);
        const deferred =
          workRuns &&
          differences !== undefined &&
          differences.length > 0 &&
          differences.every((index) =>
            bot
              ? index === MCP_SIGN_INS_POSITION
              : DEFERRED_POSITIONS.includes(index) ||
                (keepsAccess && index === PROJECT_ACCESS_POSITION),
          );
        const isSchedulesOwn = async (): Promise<boolean> =>
          withoutSecrets &&
          daemonTurnPrompt(params.turnRunId)?.onLocalModel !== true &&
          !isCoworkRoot(params.scope.workspaceId, launch.cwdRootId) &&
          (await options.turnStarter?.(
            params.scope,
            launch.prompt.messageId,
          )) === 'ordinary';
        const othersServerValues =
          !turnEnv.fromPerson &&
          usesOthersServerValues(liveSettingsOf.get(owner) ?? {}, {
            projectId: params.scope.workspaceId,
            cwdRootId: launch.cwdRootId,
          }) &&
          !(await isSchedulesOwn());
        const sameAccess =
          differences !== undefined &&
          (keepsAccess || !differences.includes(PROJECT_ACCESS_POSITION)) &&
          !differences.includes(SECRETS_POSITION) &&
          !staysApart &&
          !(withoutSecrets && liveSettingsOf.get(owner)?.holdsSecretValues) &&
          !othersServerValues &&
          !(
            isBotProjectId(params.scope.workspaceId) &&
            differences.includes(PROJECT_VALUES_POSITION)
          );
        const unsaved = keepsNoProviderSession(params.scope);
        const leftSession =
          resume === null &&
          ((unsaved && !workRuns) ||
            (await leftClaudeSession(
              options.storedSession,
              params.scope,
              resumed,
            )));
        if (signal.aborted || owner.closing) return 'failed';
        if (leftSession && !owner.agent) owner.providerSessionId = undefined;
        const missedAppTurn =
          !workRuns &&
          daemonTurnPrompt(params.turnRunId)?.followsAppTurn === true;
        const switching =
          leftSession ||
          missedAppTurn ||
          (resume !== null && resume !== resumed);
        const onLiveSession =
          !scoped &&
          sameAccess &&
          !switching &&
          owner.agent !== undefined &&
          owner.config !== config &&
          (keptNow.isLiveRun(params.turnRunId) || deferred);
        if (owner.agent && onLiveSession) {
          if (
            ['account', 'payer'].includes(
              configChangeReason(owner.config, config),
            )
          )
            return 'failed';
          const settings = liveSettingsOf.get(owner);
          if (model !== null && settings?.model !== model) {
            try {
              await owner.agent.setModel(model);
            } catch {
              return 'failed';
            }
            if (settings) liveSettingsOf.set(owner, { ...settings, model });
          }
          if (owner.config !== undefined)
            owner.config = withMovedModel(owner.config, model);
        } else if (
          owner.agent &&
          (owner.config !== config || switching || staysApart) &&
          workRuns
        ) {
          if (
            isBotProjectId(params.scope.workspaceId) &&
            owner.config !== config
          )
            throw new DaemonAgentTurnRefusedError(
              DAEMON_BOT_WORK_HAS_OLD_SETTINGS,
            );
          return 'failed';
        }
        if (
          owner.agent &&
          !onLiveSession &&
          (owner.config !== config || switching || staysApart)
        ) {
          owner.registration?.close();
          owner.registration = undefined;
          if (
            liveWork.get(owner)?.live() ||
            daemonClaudeKeptSessions().hasLiveWork(ownChat)
          )
            noticeDaemonClaudeWorkEnded(
              ownChat,
              owner.config === config
                ? 'new-session'
                : configChangeReason(owner.config, config),
            );
          owner.providerSessionId = undefined;
          const oldPort = scoped ? keptPorts.get(owner.agent) : undefined;
          if (oldPort) keptNow.release(ownChat, oldPort);
          const ending = track(endAgent(owner));
          owner.agentEnding = ending;
          const inTime = await ending;
          if (!inTime) return 'failed';
          if (owner.agentEnding === ending) owner.agentEnding = undefined;
        }
        if (shared.harnessStopped() || owner.closing) return 'failed';
        const ownPort = owner.agent ? keptPorts.get(owner.agent) : undefined;
        if (
          keptNow.hasLiveWork(ownChat) &&
          !keptNow.isOwnAgent(ownChat, ownPort)
        )
          return 'failed';
        await keptNow.endOther(ownChat, ownPort, 'new-session');
        if (shared.harnessStopped() || owner.closing) return 'failed';
        const readMode = async (): Promise<boolean> =>
          (await shared.untilAborted(() => mode.start(), signal)) !== null &&
          !signal.aborted &&
          !owner.closing &&
          !shared.harnessStopped();
        if (!(await readMode())) return 'failed';
        if (keptNow.wakeRunning(ownChat)) return 'failed';
        if (scoped && owner.agent && worksOn(owner)) return 'failed';
        retireUnusable(owner);
        if (owner.agentEnding) {
          if (!(await owner.agentEnding) || owner.closing || signal.aborted)
            return 'failed';
          owner.agentEnding = undefined;
        }
        const resumeId =
          resume ?? (owner.agent ? undefined : owner.providerSessionId);
        if (!owner.agent && resumeId !== undefined && options.storedSession) {
          const stored = await shared.untilAborted(
            () => options.storedSession?.(params.scope),
            signal,
          );
          if (stored !== resumeId || signal.aborted || owner.closing)
            return 'failed';
        }
        if (!owner.agent && !(await readMode())) return 'failed';
        if (scoped && (signal.aborted || (owner.agent && worksOn(owner))))
          return 'failed';
        const turns = shared.installOnce(options);
        const starter = ordinaryTurnStarter(
          options,
          params.scope,
          launch.prompt.messageId,
        );
        const botTurn = botTurnOf(
          options,
          params.scope,
          launch.prompt.messageId,
        );
        const gate = projectTurnGate(
          options.checkProjectTool,
          starter,
          params.scope,
          launch.prompt.messageId,
          () => owner.mode?.current() ?? 'ask',
        );
        const forked = shared.forkedTurn(launch.session.fork);
        const host: DaemonClaudeHostTurn = {
          routing: claudeRouting,
          projectEnv,
          ...(payer.routeEnv && { routeEnv: payer.routeEnv }),
          ...(payer.leasedRoute && { leasedRoute: payer.leasedRoute }),
          owner: payer.owner,
          nativeAuthenticated: !payer.leasedRoute,
          modelPermitted: true,
          ...(getsNoSecrets && { withoutSecrets: true as const }),
          ...(byOther && { forAgent: true as const }),
          ...(scoped && { withoutProxySignIn: true as const }),
          localMemoryEnabled: read.localMemoryEnabled === true,
          ...shared.hostInventory({ ...options, agentCustody: custody }),
          ...(records && {
            records: records.ofTurn(params.turnRunId),
          }),
          get ledger(): DaemonTurnToolRegistration['ledger'] {
            return owner.registration?.ledger;
          },
          botModeToolRefusal: bindClaudeBotTools(
            params.scope,
            options.checkBotTool,
            AbortSignal.any([signal, owner.ended.signal]),
            () =>
              owner.current?.host === host &&
              !owner.closing &&
              !shared.harnessStopped(),
            () => {
              const server = asks();
              return server === undefined
                ? undefined
                : `mcp__${server}__${shared.ASK_TOOL}`;
            },
            starter,
            custody,
            () => botTurn,
            () => owner.workGate ?? gate,
          ),
        };
        owner.lastHost = host;
        const suggestions = daemonPromptSuggestionsWanted(params.turnRunId);
        suggestionTurns.set(owner, {
          turnUserMessageId: launch.prompt.messageId,
          wanted: suggestions,
        });
        owner.preferences = { ...read, promptSuggestionsEnabled: suggestions };
        function asks(): string | undefined {
          const turn = owner.current;
          return turn?.waits &&
            !turn.signal.aborted &&
            !owner.ended.signal.aborted
            ? (options.routes.serverNameFor?.(params.scope) ??
                options.toolsNamespace)
            : undefined;
        }
        if (!owner.registration) {
          owner.registration = options.routes.register(
            owner.ended.signal,
            {
              requestUserAnswers: (questions, answerOptions) => {
                const { waits: turnWaits, toolTurn } = owner.current ?? {};
                return turnWaits && toolTurn
                  ? questionAnswers(
                      turnWaits,
                      daemonSecretHiding(
                        options.secrets,
                        keptClaudeChatOf(params.scope),
                        toolTurn.cwd,
                      ),
                    )(questions, answerOptions)
                  : Promise.reject(new Error('Dismissed.'));
              },
            },
            {
              ...keptClaudeChatOf(params.scope),
              loadsMoreTools: true,
              get cwdRootId(): string {
                return liveSettingsOf.get(owner)?.cwdRootId ?? launch.cwdRootId;
              },
              ...(options.secrets &&
                !getsNoSecrets &&
                payer.leasedRoute !== 'ollama' &&
                turnSecretToolsOf(params.turnRunId)),
              ...(payer.leasedRoute === 'ollama' && {
                hidesAnswers: daemonSecretHiding(
                  options.secrets,
                  keptClaudeChatOf(params.scope),
                  cwd,
                ),
              }),
              active: () =>
                !owner.closing &&
                owner.current !== undefined &&
                !owner.current.signal.aborted,
              turn: () => owner.current?.toolTurn,
              delegation: () => owner.current?.delegation,
              appToolGrants: owner.appToolGrants,
              botToolGrants: owner.botToolGrants,
              limit: async (call) => (await owner.workGate?.(call)) ?? null,
              workMessages: () => owner.workMessages,
            },
          );
        }
        const registration = owner.registration;
        const route: PluginFreeCanopyRoute = {
          serverName:
            options.routes.serverNameFor?.(params.scope) ??
            options.toolsNamespace,
          type: 'http',
          url: registration.url,
          headers: { Authorization: registration.authorization },
        };
        const agentSettings =
          options.agentSettings &&
          createClaudeSessionSettings({
            gate: options.agentSettings,
            folder: cwd,
            hasBackgroundWork: () => liveWork.get(owner)?.background() === true,
            onIdleChange: () => void end(owner, 'agent-settings'),
            tell: createClaudeSettingsNotice(
              params.scope,
              params.turnRunId,
              options.saveLeftOutNotice,
            ),
          });
        const bound: DaemonClaudeBoundSession = {
          agentCustody: custody,
          scope: params.scope,
          publishClaudeModSurfacePush: options.publishClaudeModSurfacePush,
          get route(): PluginFreeCanopyRoute {
            if (!owner.current)
              throw new Error('No turn holds the canopy route.');
            return route;
          },
          get host(): DaemonClaudeHostTurn {
            if (owner.current) return owner.current.host;
            let own = sessionHosts.get(owner);
            if (!own) {
              own = {
                routing: host.routing,
                owner: host.owner,
                nativeAuthenticated: host.nativeAuthenticated,
                ...(host.leasedRoute && { leasedRoute: host.leasedRoute }),
                modelPermitted: host.modelPermitted,
                localMemoryEnabled: host.localMemoryEnabled,
                botModeToolRefusal: bindClaudeBotTools(
                  params.scope,
                  options.checkBotTool,
                  owner.ended.signal,
                  () => !shared.harnessStopped(),
                  () => undefined,
                  starter &&
                    ((): Promise<DaemonTurnStarter> =>
                      owner.workStarter?.() ?? Promise.resolve('unknown')),
                  custody,
                  () => owner.botTurn,
                  () => owner.workGate,
                ),
              };
              sessionHosts.set(owner, own);
            }
            return own;
          },
          get preferences(): PreferencesData {
            if (!owner.current)
              throw new Error('No turn holds the preferences.');
            return owner.preferences ?? read;
          },
          isolate: (sdk: QueryOptions): QueryOptions =>
            shared.withLaunchSettings(
              { agentCustody: custody },
              params.scope,
              withoutNativeDelegation(
                {
                  ...forked.isolate(sdk),
                  ...owner.isolation.tools.isolateSdkOptions(sdk, route),
                },
                owner.current?.delegation,
              ),
              payer,
              read,
              turnEnv,
              owner.leftOut?.parts,
              agentSettings,
            ),
          onSkillCommandsLeftOut: (skill) =>
            owner.leftOut?.skillCommands(skill),
          planMode: false,
          runsSkillCommands: () =>
            owner.current !== undefined && owner.runsSkillCommands?.() === true,
          get promptSuggestions(): boolean {
            return suggestionTurns.get(owner)?.wanted === true;
          },
          hide: daemonSecretHiding(
            options.secrets,
            keptClaudeChatOf(params.scope),
            cwd,
          ),
          suggests: (turnUserMessageId) => {
            const last = suggestionTurns.get(owner);
            return (
              last?.wanted === true &&
              last.turnUserMessageId === turnUserMessageId &&
              owner.prepared === undefined &&
              !owner.current &&
              !owner.closing
            );
          },
          asks,
          approvedCall: (call) => {
            owner.appToolGrants.note(call);
            owner.botToolGrants.note(call);
          },
          ...(options.approvals && {
            approvals: {
              port: options.approvals,
              turn: () =>
                owner.closing ? undefined : owner.current?.approvals,
              cwd,
              mode: () => owner.mode?.current() ?? 'ask',
            },
          }),
          get ended(): AbortSignal | undefined {
            return owner.current ? undefined : BETWEEN_TURNS;
          },
          keptChat: keptClaudeChatOf(params.scope),
        };
        const sessionModel = claudeSessionModel(options, payer, model);
        const systemPromptAppend = pluginFreeSystemPromptAppend(
          instructions,
          resume !== null,
        );
        const rtkEnabled = turnRtkEnabled(launch, read);
        const sessionOptions: Omit<AgentSessionOptions, 'approvalMode'> = {
          cwd,
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
          chatId: params.scope.chatId,
          providerType: payer.leasedRoute === 'ollama' ? 'ollama' : 'claude',
          executionHarness: 'claude',
          assistantMode: 'default',
          ...(resumeId !== undefined &&
            options.storedSession && { sdkSessionId: resumeId }),
          ...forked.options,
          planMode: false,
          ...(sessionModel !== null && { model: sessionModel }),
          ...(launch.model.thinkingLevel !== null && {
            thinkingLevel: launch.model.thinkingLevel,
          }),
          ...(systemPromptAppend !== undefined && { systemPromptAppend }),
          ...(instructions.globalInstructionsBlock !== null && {
            globalInstructionsBlock: instructions.globalInstructionsBlock,
          }),
          ...(instructions.globalInstructionsSnapshot !== null && {
            globalInstructionsSnapshot: instructions.globalInstructionsSnapshot,
          }),
          pluginSelections: {
            collectionIds: [],
            pluginRefs: [],
            skillRefs: [],
          },
          applyGlobalPluginDefaults: false,
          deferredToolsAllowed:
            launch.capabilities.deferredToolsAllowed === true,
          rtkEnabled,
          interfaceTools: [],
          accountProxyRouting: 'off',
          ...(unsaved && {
            nativeHistory: UNSAVED_PROVIDER_SESSION,
          }),
          ...(agentSettings && { agentSettings }),
        };
        bindSteering?.({
          setApprovalMode: async (requested) => {
            const agent = owner.agent;
            if (
              !agent ||
              owner.current?.host !== host ||
              signal.aborted ||
              owner.closing
            )
              throw new Error('No live session.');
            try {
              await changeApprovalMode(
                agent,
                () => agent.setApprovalMode(requested),
                () => mode.current(),
              );
            } catch (error) {
              if (!shared.leftLooser(error)) {
                if (owner.agent === agent && owner.current?.host === host)
                  liveModes.set(agent, mode.current());
                throw error;
              }
              if (owner.agent !== agent) return;
              await end(owner, 'approval-unknown');
              if (!(await owner.slot)) throw error;
            }
          },
          target: () => owner.agent?.getSteeringTarget?.(),
          steer: ({ text, attemptId, userMessageId, target }) => {
            const refusal = shared.refusedSteer(
              text,
              attemptId,
              custody,
              options.agentCustody,
            );
            if (refusal) return Promise.resolve(refusal);
            const submit = owner.agent?.submitSteeringInput?.bind(owner.agent);
            const { followUps } = owner;
            if (!submit || !followUps)
              return Promise.reject(new Error('No session.'));
            return followUps.submit(attemptId, userMessageId, () =>
              submit(text, attemptId, userMessageId, target),
            );
          },
          withdraw: (attemptId) =>
            owner.agent?.withdrawSteeringInput?.(attemptId) ??
            Promise.resolve({ kind: 'unsupported', attemptId }),
        });
        return turns.run(bound, () =>
          runInAgentWorker(
            { kind: 'turn', runId: params.turnRunId },
            () =>
              new Promise<Outcome>((resolve) => {
                let taken = false;
                let answered = false;
                let frames = 0;
                let open = true;
                const leftOut = shared.leftOutNotices(
                  turnEnv,
                  params,
                  custody,
                  options.saveLeftOutNotice,
                );
                const over = new AbortController();
                const unlisten = (): void =>
                  signal.removeEventListener('abort', cancel);
                const settle = (result: Outcome, stopped = false): void => {
                  if (!open) return;
                  open = false;
                  leftOut?.close();
                  unlisten();
                  const { route } = owner;
                  const later = owner.followUps?.letGo() ?? [];
                  const readsLate =
                    !stopped &&
                    (later.some(isInputPickup) ||
                      owner.followUps?.mayBeReadLater() === true);
                  if (owner.current === turn) {
                    owner.current = undefined;
                    if (!scoped && owner.agent && !liveModes.has(owner.agent))
                      retireUnusable(owner);
                    if (
                      !scoped &&
                      (result === 'completed' || readsLate) &&
                      owner.agent
                    )
                      owner.idleRunId = params.turnRunId;
                    keepWork(owner, params.turnRunId, {
                      stopped,
                      accepted: taken,
                    });
                  }
                  over.abort();
                  resolve(result);
                  if (route) for (const data of later) route(data);
                };
                const onEvent = (data: unknown): void => {
                  if (!open) return;
                  if (forked.cutoffLost()) return settle('session_missing');
                  const type = shared.field(data, 'type');
                  if (
                    resumeId !== undefined &&
                    options.storedSession &&
                    shared.resumeTargetMissing(data, resumeId)
                  )
                    return settle('session_missing');
                  const sessionId = shared.field(data, 'session_id');
                  answered ||=
                    typeof sessionId === 'string' &&
                    shared.CLI_MESSAGE_TYPES.has(String(type));
                  if (
                    !taken &&
                    typeof sessionId === 'string' &&
                    (answered ||
                      claudeStartedMessage(data, launch.prompt.messageId))
                  ) {
                    taken = true;
                    owner.providerSessionId = sessionId;
                    owner.acceptedRunId = params.turnRunId;
                    const port = owner.agent && keptPorts.get(owner.agent);
                    if (port) kept.acceptReuse(keptChat, port);
                    accepted();
                    leftOut?.accepted();
                  }
                  const terminal =
                    type === 'result' &&
                    shared.field(data, 'parent_tool_use_id') == null &&
                    claudeResultEnds(data, launch.prompt.messageId);
                  const completed =
                    frames > 0 &&
                    shared.field(data, 'subtype') === 'success' &&
                    shared.field(data, 'is_error') !== true;
                  const finish = (): void => {
                    if (taken && (terminal || shared.fits(data))) {
                      if (answered) frames += 1;
                      emit({
                        kind: 'transcript',
                        terminal,
                        payload: terminal ? shared.terminalPayload(data) : data,
                      });
                    }
                    const steering = taken
                      ? owner.agent?.getSteeringCapabilities?.()
                      : undefined;
                    if (steering) emit({ kind: 'steering', ...steering });
                    if (type === 'error') settle('failed');
                    else if (terminal)
                      settle(completed ? 'completed' : 'failed');
                  };
                  const finishWith = (deliveries: readonly unknown[]): void => {
                    if (taken)
                      for (const payload of deliveries)
                        emit({ kind: 'transcript', terminal: false, payload });
                    finish();
                  };
                  if (
                    !(terminal || type === 'error') ||
                    owner.followUps?.takeBack(finishWith) !== true
                  )
                    finish();
                };
                const turn: CurrentTurn = {
                  host,
                  waits,
                  signal,
                  onEvent,
                  settle,
                  approvals: {
                    turnRunId: params.turnRunId,
                    signal: over.signal,
                    messageId: launch.prompt.messageId,
                  },
                  toolTurn: {
                    cwd,
                    messageId: launch.prompt.messageId,
                    signal,
                    turnRunId: params.turnRunId,
                  },
                  delegation,
                };
                function cancel(): void {
                  settle('failed', true);
                  if (scoped) return void end(owner);
                  const agent = owner.agent;
                  const stopped = (
                    agent
                      ? interruptAgent(owner, agent).then((stop) =>
                          stop.outcome === 'not-native-claude'
                            ? end(owner)
                            : undefined,
                        )
                      : end(owner)
                  ).catch(() => end(owner));
                  stopping?.(stopped);
                }
                if (signal.aborted || shared.harnessStopped() || owner.closing)
                  return settle('failed');
                const kept = daemonClaudeKeptSessions();
                const keptChat = keptChatOfKey(owner.chatKey);
                if (kept.wakeRunning(keptChat)) return settle('failed');
                signal.addEventListener('abort', cancel, { once: true });
                owner.idleRunId = undefined;
                owner.current = turn;
                owner.leftOut = leftOut;
                owner.mode = mode;
                const commandsOfSkills = shared.mayRunSkillCommands(
                  turnEnv,
                  params,
                  custody,
                );
                owner.runsSkillCommands = (): boolean =>
                  commandsOfSkills &&
                  !signal.aborted &&
                  mode.current() === 'full-access';
                owner.botTurn = botTurn;
                owner.workStarter =
                  owner.agent && worksOn(owner)
                    ? sharedStarter(owner.workStarter, starter)
                    : starter;
                owner.workGate =
                  owner.agent && worksOn(owner)
                    ? sharedProjectGate(owner.workGate, gate)
                    : gate;
                owner.workMessages = [
                  ...(owner.agent && worksOn(owner) ? owner.workMessages : []),
                  launch.prompt.messageId,
                ];
                if (scoped) endWithScopedTurn.add(owner);
                const reused = owner.agent !== undefined;
                const liveNow = liveSettingsOf.get(owner);
                if (bot && reused && liveNow)
                  liveSettingsOf.set(owner, {
                    ...liveNow,
                    forPerson: turnEnv.fromPerson,
                  });
                const text = shared.promptText(
                  unsaved && owner.agent
                    ? {
                        launch: { prompt: withoutHistoryReplay(launch.prompt) },
                      }
                    : { launch },
                );
                if (!owner.agent) {
                  if (payer.leaseId !== undefined) {
                    const lease = options.holdLease?.(params.turnRunId);
                    if (!lease) {
                      payerLost = true;
                      return settle('failed');
                    }
                    owner.lease = lease;
                  }
                  const work = new ClaudeLiveWork();
                  sessionHosts.delete(owner);
                  liveWork.set(owner, work);
                  spawnAccounts.set(
                    owner,
                    payer.leasedRoute
                      ? undefined
                      : daemonClaudeAccountNow(payer.claudeFolder?.path),
                  );
                  const opensValues =
                    options.secrets !== undefined &&
                    !getsNoSecrets &&
                    [launch.approval.mode, mode.current()].includes(
                      'full-access',
                    );
                  const started = new ClaudeSecretAccess({
                    guard: options.secrets?.guard,
                    work,
                    sender,
                    opensValues,
                    offersTools: !getsNoSecrets,
                  });
                  secretAccessOf.set(owner, started);
                  liveSettingsOf.set(owner, {
                    reusable: true,
                    staysApartFrom: (who) => started.staysApartFrom(who),
                    cwdRootId: launch.cwdRootId,
                    model,
                    thinkingLevel: launch.model.thinkingLevel,
                    fullAccess: launch.approval.mode === 'full-access',
                    ...(options.secrets &&
                      !withoutSecrets &&
                      [launch.approval.mode, mode.current()].includes(
                        'full-access',
                      ) && { holdsSecretValues: true as const }),
                    mayUseSecrets: !withoutSecrets,
                    ...serverValuesOf(turnEnv),
                    planMode: false,
                    deferredToolsAllowed:
                      launch.capabilities.deferredToolsAllowed === true,
                    pluginIds:
                      chosenPicksOf.get(owner) ?? pluginIdsOf.get(owner) ?? [],
                    agent: chosenAgentOf.get(owner),
                    ...(bot && { forPerson: turnEnv.fromPerson }),
                    ...(allowedServers.length > 0 && {
                      allowedProjectServers: true as const,
                    }),
                    account: spawnAccounts.get(owner),
                    ...(payer.claudeFolder && {
                      claudeFolder: payer.claudeFolder.path,
                    }),
                    ...(serviceLogin !== undefined && { serviceLogin }),
                    payer: {
                      route: payer.route,
                      ...(payer.leaseId !== undefined && {
                        leaseId: payer.leaseId,
                      }),
                      workContext: payer.workContext,
                    },
                  });
                  const followUps = createClaudeFollowUps({
                    withdraw: (attemptId) =>
                      owner.agent?.withdrawSteeringInput?.(attemptId),
                    mayReturn: (messageId) =>
                      followUpMayReturn(options, params.scope, messageId),
                    waitMs: options.deadlines?.takeBackMs,
                  });
                  owner.followUps = followUps;
                  const route = (data: unknown): void => {
                    if (
                      liveWork.get(owner) !== work ||
                      owner.ended.signal.aborted ||
                      followUps.holds(data)
                    )
                      return;
                    const holder = daemonClaudeKeptSessions();
                    const held = holder.holds(keptChat);
                    if (owner.current) {
                      if (held) holder.observe(keptChat, data);
                      else work.observe(data);
                      owner.current.onEvent(data);
                    } else if (held) {
                      holder.event(keptChat, data);
                    } else {
                      work.observe(data);
                      const answersInput = isInputPickup(data);
                      if (owner.idleRunId && (work.live() || answersInput))
                        keepWork(owner, owner.idleRunId, {
                          late: true,
                          answersInput,
                        });
                      if (answersInput) holder.event(keptChat, data);
                    }
                  };
                  owner.route = route;
                  const { session: agent, follow } = shared.createSession(
                    sessionOptions,
                    route,
                    () => owner.mode ?? mode,
                    claudeTurnProvider(payer, model),
                    shared.turnRulesDeny(options, payer, params.scope),
                  );
                  owner.agent = agent;
                  followers.set(agent, follow);
                  void follow().catch(() => undefined);
                  liveModes.set(agent, mode.current());
                  keptPorts.set(agent, {
                    destroy: () =>
                      owner.agent === agent && !owner.ended.signal.aborted
                        ? end(owner)
                        : Promise.resolve(),
                    interrupt: () => interruptAgent(owner, agent),
                    setApprovalMode: async (requested) => {
                      try {
                        await changeApprovalMode(
                          agent,
                          () => agent.setApprovalMode(requested),
                          () => (owner.mode ?? mode).current(),
                        );
                      } catch (error) {
                        if (
                          owner.agent === agent &&
                          !kept.wakeRunning(keptChat)
                        ) {
                          retireUnusable(owner);
                          armIdle(owner);
                        }
                        throw error;
                      }
                    },
                    isAlive: () =>
                      !owner.closing &&
                      owner.agent === agent &&
                      agent.isDisposed?.() !== true,
                    stopTask: (taskId) =>
                      stopTaskForClaudeSession(
                        params.scope.workspaceId,
                        params.scope.worktreeId,
                        params.scope.chatId,
                        taskId,
                      ).catch((error: unknown) => {
                        if (isSessionUnavailableForTaskStopError(error))
                          return 'session-ended' as const;
                        throw error;
                      }),
                  });
                  owner.config = config;
                  watchLease(owner, agent);
                } else {
                  void owner.agent.setRtkEnabled?.(rtkEnabled);
                }
                const turnPort = keptPorts.get(owner.agent);
                const turnWork = liveWork.get(owner);
                if (turnPort && turnWork)
                  kept.begin(keptChat, turnPort, {
                    work: turnWork,
                    account: spawnAccounts.get(owner),
                    leased: owner.lease !== undefined,
                    ...(liveSettingsOf.has(owner) && {
                      settings: liveSettingsOf.get(owner),
                    }),
                  });
                const agentNow = owner.agent;
                const quickModel =
                  reused && !workRuns && !payer.leasedRoute
                    ? launch.model.quick?.model
                    : undefined;
                const settings =
                  launch.model.quick || hasQuickTurnSettings(agentNow)
                    ? applyClaudeQuickTurn(agentNow, params, launch, {
                        model,
                        quickModel: quickModel ?? undefined,
                      })
                    : undefined;
                const send = (): void => {
                  agentNow.sendMessage(text, {
                    userMessageId: launch.prompt.messageId,
                    userInitiatedTurn: true,
                  });
                };
                const keepsMode =
                  liveModes.get(agentNow) === mode.current() &&
                  !(
                    reused &&
                    payer.leasedRoute === 'ollama' &&
                    mode.current() === 'full-access'
                  );
                if (settings)
                  void settings
                    .then(() =>
                      keepsMode && liveModes.get(agentNow) === mode.current()
                        ? undefined
                        : changeApprovalMode(
                            agentNow,
                            () =>
                              followers.get(agentNow)?.() ?? Promise.resolve(),
                            () => mode.current(),
                          ),
                    )
                    .then(
                      () => {
                        if (open) send();
                      },
                      () => settle('failed'),
                    );
                else if (keepsMode) send();
                else {
                  void changeApprovalMode(
                    agentNow,
                    () => followers.get(agentNow)?.() ?? Promise.resolve(),
                    () => mode.current(),
                  ).then(
                    () => {
                      if (open) send();
                    },
                    () => settle('failed'),
                  );
                }
              }),
          ),
        );
      }
    },

    holds: (params) => sessions.has(chatKeyOf(params)),

    release: async (params) => {
      const held = sessions.get(chatKeyOf(params));
      if (!held) return null;
      if (
        busy(held) ||
        daemonClaudeKeptSessions().hasLiveWork(keptChatOfKey(held.chatKey))
      )
        return DAEMON_CLAUDE_CHAT_BUSY;
      await end(held);
      return null;
    },

    close,
  };
}
