import { claudePlaceOf } from '@canopy/core-platform/claude-place';
import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { UNSAVED_PROVIDER_SESSION } from './agent-unsaved-provider-session';
import {
  bindClaudeBotTools,
  botTurnToolNames,
  botTurnOf,
  serviceCommandRefusal,
  DAEMON_REFUSED_DELEGATE_TOOLS,
  type DaemonBotOwnToolCheck,
  type DaemonBotToolCheck,
  type DaemonTurnStarterReader,
  ordinaryTurnStarter,
} from './agent-claude-bot-tools';
import {
  openClaudeDelegation,
  withDelegationGuidance,
  withoutNativeDelegation,
} from './agent-claude-delegation';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
  type DaemonProjectTurnTools,
} from './project-turn-tools';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  Options as QueryOptions,
} from '@anthropic-ai/claude-agent-sdk';
import {
  type ClaudeSettingsGate,
  type ClaudeSessionSettings,
  createClaudeSessionSettings,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type { AgentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import {
  configureClaudeRuntimeHostPort,
  hasClaudeRuntimeHostPort,
} from '@canopy/core-runtime/node/agent/providers/claude';
import type {
  AgentProvider,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import {
  BOT_TOOLS_MISSING,
  isPluginFreeClaudeTurn,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  ClaudeCodeProvider,
  installHostedClaudeSdkAttempt,
  interruptClaudeSessionForStop,
  runClaudeModSurfaceCommand,
  stopTaskForClaudeSession,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
import { isSessionUnavailableForTaskStopError } from '@canopy/core-runtime/node/agent/session';
import { loadDaemonClaudeModels } from './chat-repository-port';
import {
  claudeResultEnds,
  claudeStartedMessage,
  ClaudeLiveWork,
  DAEMON_CLAUDE_KEPT_NO_SESSION,
  DAEMON_CLAUDE_WAKE_TOOL_WAIT_MS,
  daemonClaudeAccount,
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
  noticeDaemonClaudeWorkEnded,
  type KeptClaudeAgent,
  type KeptClaudeChat,
  type KeptClaudeToolDecision,
  type WorkerAgentApprovalMode,
} from './agent-claude-kept-sessions';
import { daemonClaudeOwnKey } from './agent-claude-own-key';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { scopedClaudeSettingsEnvironment } from './scoped-turn-environment';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { startsHomeMcp } from './agent-claude-home-mcp';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import {
  claudeMcpVariables,
  claudeOwnServerVariables,
  claudeProjectEnvironment,
  type DaemonTurnEnvironment,
  type DaemonTurnEnvironmentReader,
} from './agent-turn-environment';
import type { createDaemonTurnStartedByReader } from './chat-turn-starter';
import type { createDaemonFollowUpReturnReader } from './chat-host-requeue';
import {
  createClaudeFollowUps,
  isInputPickup,
} from './agent-claude-follow-ups';
import {
  type ClaudeLeftOutNotices,
  createClaudeLeftOutNotices,
  createClaudeSettingsNotice,
  type SaveClaudeLeftOutNotice,
} from './claude-left-out-notices';
import type { ClaudePlan } from './claude-plan-proposals';
import {
  drainChatSessionEvents,
  getChildToolLiveness,
  isSessionAccountProxyRouted,
  markSessionTeardownCause,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import { installDaemonAgentSessionHost } from './agent-session-host';
import {
  awaitDaemonPromptSuggestion,
  daemonPromptSuggestionsWanted,
  endDaemonPromptSuggestionWait,
  offerDaemonPromptSuggestion,
} from './agent-claude-suggestions';
import {
  agentVersionOf,
  pluginPicksOf,
  type DaemonClaudeLiveSettings,
} from './chat-turn-session-reuse';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import type { AgentInterfacePort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { createWindowsStdioPort } from '@canopy/core-platform/execution-host/windows-stdio';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import {
  CLAUDE_SCHEDULER_OFF,
  withClaudeApprovalFallback,
  claudeSetupNeedsApp,
  withClaudeProjectSettings,
  withClaudeSettingsEnvironment,
  claudeHomeMcp,
  assertClaudeSettingsUsable,
  claudeSettingsEnvironments,
  claudeProjectServerAdmissionsIn,
  claudeProjectServersIn,
  claudePartsLeftOut,
  withClaudeSkillCommandNotes,
  withGatedClaudeSkillCommands,
} from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';
import { inClaudeFolder } from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import { claudeFolderInSettings, claudeFolderProblem } from './claude-folder';
import { createAgentHostClaudeLaunchReaders } from '@canopy/execution-engine/node/agent-host/daemon-host/claude-launch-readers';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  pluginFreeSession,
  pluginFreeSystemPromptAppend,
  serviceLoginSettings,
  type PluginFreeCanopyRoute,
} from '@canopy/execution-engine/node/agent-host/daemon-host/plugin-free-session';
import {
  DAEMON_TURN_PAYER_LOST_MESSAGE,
  DaemonAgentTurnRefusedError,
  questionAnswers,
  type DaemonAgentHostServeOptions,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import {
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnScope,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnSteerResult,
  type CanopyAgentCustodyMode,
} from '@canopy/protocol/canopy-core';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonClaudeHostPorts,
  DaemonClaudeHostPortRefusedError,
  narrow,
  type DaemonClaudeHostTurn,
  type ClaudeMcpHttpProxyService,
} from './agent-claude-host-ports';
import {
  turnRtkEnabled,
  isAdmittedClaudeSession,
} from './agent-claude-turn-admission';
import { isOllamaModel, ollamaModelName } from './preference-model-facts';
import {
  claudeSessionModel,
  claudeTurnPayer,
  releaseLeaseAfter,
  type ClaudeTurnPayer,
  type DaemonClaudeLeaseSource,
} from './agent-claude-turn-lease';
import {
  claudeRecordsAtMost,
  createDaemonClaudeTurnRecords,
  type DaemonClaudeTurnRecordPorts,
} from './agent-claude-turn-records';
import {
  createDaemonClaudeTurnMode,
  isApprovalModeDowngrade,
  type DaemonClaudeTurnMode,
} from './agent-turn-approval-mode';
import {
  daemonAmbientEnv,
  daemonSecretHiding,
  guardDaemonTurnEvents,
  type DaemonSecretHiding,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  noteDaemonSecretApprovals,
  noteDaemonSecretStop,
  runsWithoutSecrets,
  turnSecretToolsOf,
} from './agent-secret-turn-tools';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import type { DaemonTurnLeaseHold } from './chat-turn-credentials';
import type { DaemonCanopyTurnRoutes } from './canopy-tool-server';
import {
  createDaemonAppToolGrants,
  createDaemonToolGrants,
  type DaemonAppToolGrants,
} from './canopy-turn-interface-tools';
import {
  rulesDenyInFullAccess,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import {
  createDaemonChatTurnApprovalSession,
  type DaemonApprovalTurn,
} from './agent-claude-turn-approvals';

export {
  ClaudeCodeProvider,
  claudeProjectServersIn,
  claudeSetupNeedsApp,
  runClaudeModSurfaceCommand,
};
export { interruptClaudeSessionForStop, stopTaskForClaudeSession };

export const DAEMON_CLAUDE_APPROVAL_UNAVAILABLE =
  'Approvals are not available on the daemon agent host.';

export { DAEMON_CLAUDE_BOT_TOOLS_UNAVAILABLE } from './agent-claude-bot-tools';

export const DAEMON_CLAUDE_TOOL_CHECK_FAILED =
  'The tool check did not finish, so the tool was not run.';

export const DAEMON_CLAUDE_PLAN_EXIT_DENIED =
  'Plan shared with the user for review. Stay in plan mode and await their next message.';

export const DAEMON_CLAUDE_PLAN_NOT_SAVED =
  'The plan could not be saved for review, so the user has not seen it. Stay in plan mode and write the plan in your reply instead.';

export const DAEMON_CLAUDE_TOOL_CHECK_DEADLINE_MS = 30_000;

export const DAEMON_CLAUDE_KEPT_TOOL_CHECK_DEADLINE_MS =
  DAEMON_CLAUDE_WAKE_TOOL_WAIT_MS + 15_000;

const HOOK_MATCHER_TIMEOUT_S = 60;

const HOOK_NO_LIMIT_S = 2_147_000;

export function daemonClaudeHookTimeoutS(
  waitsForPerson: null | undefined,
): number {
  return waitsForPerson === null ? HOOK_NO_LIMIT_S : HOOK_MATCHER_TIMEOUT_S;
}

const promptsOpen = new Map<string, number>();

const promptClosed = new Map<string, Set<() => void>>();

function markPromptOpen(toolUseId: string, isOpen: boolean): void {
  const count = (promptsOpen.get(toolUseId) ?? 0) + (isOpen ? 1 : -1);
  if (count > 0) {
    promptsOpen.set(toolUseId, count);
    return;
  }
  promptsOpen.delete(toolUseId);
  for (const closed of promptClosed.get(toolUseId) ?? []) closed();
}

function watchPromptClosed(
  toolUseId: string | undefined,
  closed: () => void,
): () => void {
  if (toolUseId === undefined) return () => undefined;
  const waiting = promptClosed.get(toolUseId) ?? new Set();
  promptClosed.set(toolUseId, waiting);
  waiting.add(closed);
  return () => {
    waiting.delete(closed);
    if (waiting.size === 0) promptClosed.delete(toolUseId);
  };
}

export function daemonClaudePromptOpen(toolUseId: string | undefined): boolean {
  return toolUseId !== undefined && promptsOpen.has(toolUseId);
}

type PreToolUseMatcher = NonNullable<
  NonNullable<QueryOptions['hooks']>['PreToolUse']
>[number];

const deniedTool = (
  reason: string = DAEMON_CLAUDE_TOOL_CHECK_FAILED,
): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  },
});

function hookToolUseId(input: unknown): string | undefined {
  const id: unknown =
    typeof input === 'object' && input !== null
      ? Reflect.get(input, 'tool_use_id')
      : undefined;
  return typeof id === 'string' ? id : undefined;
}

function hookAllows(output: HookJSONOutput): boolean {
  return (
    field(field(output, 'hookSpecificOutput'), 'permissionDecision') === 'allow'
  );
}

const hookPromptKeys = new AsyncLocalStorage<string>();

function failClosedHook(hook: HookCallback, deadlineMs: number): HookCallback {
  return (input, toolUseID, options) =>
    new Promise<HookJSONOutput>((resolve) => {
      if (options.signal.aborted) return resolve(deniedTool());
      const id = toolUseID ?? hookToolUseId(input);
      const promptKey = id || randomUUID();
      const { approvedCall } = bound?.turns.getStore() ?? {};
      let settled = false;
      const settle = (output: HookJSONOutput): void => {
        if (settled) return;
        settled = true;
        if (hookAllows(output))
          approvedCall?.({
            toolName: String(field(input, 'tool_name')),
            input: field(input, 'tool_input'),
            toolUseId: id,
          });
        clearTimeout(timer);
        unwatch();
        options.signal.removeEventListener('abort', deny);
        resolve(output);
      };
      const refused = new AbortController();
      const signal = AbortSignal.any([options.signal, refused.signal]);
      const deny = (): void => {
        settle(deniedTool());
        refused.abort();
      };
      const expire = (): void => {
        if (daemonClaudePromptOpen(promptKey)) restart();
        else deny();
      };
      const restart = (): void => {
        clearTimeout(timer);
        timer = setTimeout(expire, deadlineMs);
      };
      const between = keptToolGate('hook');
      let timer = setTimeout(
        expire,
        between ? DAEMON_CLAUDE_KEPT_TOOL_CHECK_DEADLINE_MS : deadlineMs,
      );
      const unwatch = watchPromptClosed(promptKey, restart);
      options.signal.addEventListener('abort', deny, { once: true });
      void Promise.resolve(between ?? { allow: true as const })
        .then((decision) =>
          decision.allow
            ? hookPromptKeys.run(promptKey, () =>
                hook(input, toolUseID, { ...options, signal }),
              )
            : deniedTool(decision.reason),
        )
        .then(settle, deny);
    });
}

type ProposePlan = (input: Record<string, unknown>) => Promise<boolean>;

function failClosedCanUseTool(
  canUseTool: CanUseTool,
  proposePlan: ProposePlan | undefined,
): CanUseTool {
  return async (toolName, input, options) => {
    try {
      const between = keptToolGate('ask');
      if (between) {
        const decision = await between;
        if (!decision.allow)
          return { behavior: 'deny', message: decision.reason };
      }
      if (toolName === 'ExitPlanMode')
        return (await proposePlan?.(input)) === true
          ? {
              behavior: 'deny',
              message: DAEMON_CLAUDE_PLAN_EXIT_DENIED,
              interrupt: true,
            }
          : { behavior: 'deny', message: DAEMON_CLAUDE_PLAN_NOT_SAVED };
      const result = await canUseTool(toolName, input, options);
      if (result?.behavior === 'allow' && !options.signal.aborted)
        bound?.turns.getStore()?.approvedCall?.({
          toolName,
          input: result.updatedInput ?? input,
          toolUseId: options.toolUseID,
        });
      return result;
    } catch {
      return { behavior: 'deny', message: DAEMON_CLAUDE_TOOL_CHECK_FAILED };
    }
  };
}

export function failClosedSdkOptions(
  options: QueryOptions,
  custody: CanopyAgentCustodyMode,
  deadlineMs: number = DAEMON_CLAUDE_TOOL_CHECK_DEADLINE_MS,
  planMode = false,
  hookTimeoutS: number = HOOK_MATCHER_TIMEOUT_S,
  promptSuggestions = false,
  proposePlan?: ProposePlan,
): QueryOptions {
  const { hooks, canUseTool } = options;
  const preToolUse = hooks?.PreToolUse;
  const guard = (matcher: PreToolUseMatcher): PreToolUseMatcher => ({
    ...matcher,
    timeout: hookTimeoutS,
    onFailure: 'block',
    hooks: matcher.hooks.map((hook) => failClosedHook(hook, deadlineMs)),
  });
  const restricted: QueryOptions = {};
  if (custody === 'daemon') {
    restricted.disallowedTools = [
      ...new Set([
        ...(options.disallowedTools ?? []),
        ...DAEMON_REFUSED_DELEGATE_TOOLS,
      ]),
    ];
    restricted.settings = serviceLoginSettings(options.settings);
  }
  return {
    ...options,
    ...restricted,
    permissionMode: planMode ? 'plan' : 'default',
    allowDangerouslySkipPermissions: false,
    promptSuggestions,
    ...(canUseTool && {
      canUseTool: failClosedCanUseTool(canUseTool, proposePlan),
    }),
    ...(hooks &&
      preToolUse && {
        hooks: { ...hooks, PreToolUse: preToolUse.map(guard) },
      }),
  };
}

function untilAborted<T>(
  read: () => Promise<T | null | undefined> | undefined,
  signal: AbortSignal,
  deadlineMs?: number,
): Promise<T | null> {
  return new Promise((resolve) => {
    const onAbort = (): void => resolve(null);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer =
      deadlineMs === undefined ? undefined : setTimeout(onAbort, deadlineMs);
    void Promise.resolve()
      .then(read)
      .then(
        (value) => resolve(value ?? null),
        () => resolve(null),
      )
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      });
  });
}

export const DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS = 10_000;

export const DAEMON_CLAUDE_TEARDOWN_WAIT_MS = 20_000;

export const DAEMON_CLAUDE_HOST_STOPPED =
  'A Claude session did not end in time, so this agent host runs no more Claude turns. Restart the app to run them again.';

export const DAEMON_CLAUDE_CHAT_BUSY =
  "The chat's previous Claude session has not ended yet.";

type ClaudeHarness = NonNullable<DaemonAgentHostServeOptions['claudeHarness']>;
type Outcome = Awaited<ReturnType<ClaudeHarness['run']>>;

export type DaemonClaudeTurnRoutes = DaemonCanopyTurnRoutes;

export const daemonAgentSessionRuntime = {
  drainChatSessionEvents,
  getChildToolLiveness,
  isSessionAccountProxyRouted,
  markSessionTeardownCause,
};

function promptText(params: {
  readonly launch?: Pick<WorkerAgentTurnLaunch, 'prompt'>;
}): string {
  return (
    params.launch?.prompt.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n\n') ?? ''
  );
}

type TurnLogin = Pick<
  DaemonClaudeTurnHarnessOptions,
  'agentCustody' | 'serviceLogin'
>;

function turnCustody(
  options: TurnLogin,
  turnRunId: string,
): CanopyAgentCustodyMode {
  return options.serviceLogin?.(turnRunId) === undefined
    ? options.agentCustody
    : 'daemon';
}

function turnRefusal(
  params: WorkerAgentTurnRunParams,
  {
    agentCustody,
    routes,
  }: Pick<DaemonClaudeTurnHarnessOptions, 'agentCustody' | 'routes'>,
): string | null {
  if (
    isBotProjectId(params.scope.workspaceId) &&
    routes.serverNameFor?.(params.scope) === undefined
  )
    return BOT_TOOLS_MISSING;
  return serviceCommandRefusal(promptText(params), agentCustody);
}

const UNCHECKED_STEER =
  'This turn started without the desktop app, so it takes no more input.';

function refusedSteer(
  text: string,
  attemptId: string,
  custody: CanopyAgentCustodyMode,
  agentCustody: CanopyAgentCustodyMode = custody,
): WorkerAgentTurnSteerResult | null {
  const reason =
    custody === agentCustody
      ? serviceCommandRefusal(text, custody)
      : UNCHECKED_STEER;
  if (!reason) return null;
  const refusal = chatInputRefusal('steering-unavailable');
  return {
    kind: 'rejected',
    attemptId,
    reason,
    refusal,
    ...(reason === UNCHECKED_STEER && { fallback: 'ordinary' as const }),
  };
}

export const followUpMayReturn = (
  {
    followUpMayReturn: read,
  }: Pick<DaemonClaudeTurnHarnessOptions, 'followUpMayReturn'>,
  scope: WorkerAgentTurnScope,
  messageId: string,
): Promise<boolean> => read?.(scope, messageId) ?? Promise.resolve(true);

export interface DaemonClaudeTurnHarnessOptions extends DaemonClaudeLeaseSource {
  readonly ownedChildAddon?: string;
  readonly dataDir: string;
  readonly toolsNamespace: string;
  readonly checkBotTool?: DaemonBotToolCheck;
  readonly checkOwnBotTool?: DaemonBotOwnToolCheck;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly heldToItsBots?: DaemonProjectTurnTools['heldToItsBots'];
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly serviceLogin?: (turnRunId: string) => string | undefined;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly routes: DaemonClaudeTurnRoutes;
  readonly publishClaudeModSurfacePush?: AgentHostHooks['publishClaudeModSurfacePush'];
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly turnEnvironment?: DaemonTurnEnvironmentReader;
  readonly deadlines?: {
    readonly teardownMs: number;
    readonly waitMs: number;
    readonly takeBackMs?: number;
  };
  readonly proposePlan?: (plan: ClaudePlan) => Promise<boolean>;
  readonly approvals?: DaemonChatTurnApprovalPort;
  readonly turnStarter?: DaemonTurnStarterReader;
  readonly botTurn?: DaemonBotTurnReader;
  readonly startedByPerson?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly turnStartedBy?: ReturnType<typeof createDaemonTurnStartedByReader>;
  readonly saveLeftOutNotice?: SaveClaudeLeftOutNotice;
  readonly agentSettings?: ClaudeSettingsGate;
  readonly followUpMayReturn?: ReturnType<
    typeof createDaemonFollowUpReturnReader
  >;
  readonly storedMode?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly records?: DaemonClaudeTurnRecordPorts;
  readonly readInventory?: NonNullable<DaemonClaudeHostTurn['readInventory']>;
  readonly secrets?: DaemonTurnSecrets;
}

interface BoundTurn {
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly scope: WorkerAgentTurnScope;
  readonly publishClaudeModSurfacePush?: AgentHostHooks['publishClaudeModSurfacePush'];
  readonly host: DaemonClaudeHostTurn;
  readonly preferences: PreferencesData;
  readonly route: PluginFreeCanopyRoute;
  readonly isolate: (options: QueryOptions) => QueryOptions;
  readonly planMode: boolean;
  readonly runsSkillCommands: () => boolean;
  readonly onSkillCommandsLeftOut?: (skill: string) => void;
  readonly proposePlan?: ProposePlan;
  readonly promptSuggestions: boolean;
  readonly suggests: (turnUserMessageId: string) => boolean;
  readonly hide: DaemonSecretHiding;
  readonly onSuggested?: () => void;
  readonly asks: () => string | undefined;
  readonly approvedCall?: DaemonAppToolGrants['note'];
  readonly approvals?: {
    readonly port: DaemonChatTurnApprovalPort;
    readonly turn: () => DaemonApprovalTurn | undefined;
    readonly cwd: string;
    readonly mode: () => ApprovalMode;
  };
  readonly ended?: AbortSignal;
  readonly keptChat?: KeptClaudeChat;
}

interface ClaudeTurnEnv {
  readonly projectEnv: Readonly<Record<string, string>>;
  readonly homeMcpVariables?: Readonly<Record<string, string>>;
  readonly claudeFolder?: string;
  readonly ownServerVariables?: Readonly<Record<string, string>>;
  readonly fromPerson: boolean;
  readonly sentByPerson: boolean;
  readonly withoutProxySignIn?: true;
}

async function readClaudeTurnEnv(
  options: Pick<
    DaemonClaudeTurnHarnessOptions,
    | 'turnEnvironment'
    | 'turnStartedBy'
    | 'claudeFolder'
    | 'agentCustody'
    | 'serviceLogin'
  >,
  params: WorkerAgentTurnRunParams,
  cwd: string,
  signal: AbortSignal,
): Promise<ClaudeTurnEnv | null> {
  const { turnEnvironment, claudeFolder, turnStartedBy } = options;
  const folder = claudeFolder?.(params.turnRunId);
  const { configDir } = folder ? claudePlaceOf(folder.path) : {};
  const messageId = params.launch?.prompt.messageId;
  const startedBy =
    messageId === undefined
      ? undefined
      : await untilAborted(
          () => turnStartedBy?.(params.scope, messageId),
          signal,
        );
  const sentByPerson = startedBy === 'person' || startedBy === 'outside_agent';
  const started = (read: DaemonTurnEnvironment): ClaudeTurnEnv => ({
    sentByPerson,
    ...(isDaemonScopedRun(params.turnRunId) && {
      withoutProxySignIn: true as const,
    }),
    ...(folder && { claudeFolder: folder.path }),
    projectEnv: {
      ...claudeProjectEnvironment(read),
      ...(configDir !== undefined && { CLAUDE_CONFIG_DIR: configDir }),
      ...(isBotProjectId(params.scope.workspaceId) && CLAUDE_SCHEDULER_OFF),
    },
    fromPerson: read.shell !== undefined,
    ...(startsHomeMcp(params) && {
      homeMcpVariables: claudeMcpVariables(read),
      ...(read.shellForOwnServers && {
        ownServerVariables: claudeOwnServerVariables(read),
      }),
    }),
  });
  const checked = async (
    read: DaemonTurnEnvironment,
  ): Promise<ClaudeTurnEnv | null> => {
    const problem = await untilAborted(
      () =>
        claudeFolderProblem(
          folder,
          claudeFolderInSettings(read.variables),
        ).then((text) => [text]),
      signal,
    );
    if (problem?.[0] !== undefined)
      throw new DaemonAgentTurnRefusedError(problem[0]);
    const env = problem && started(read);
    if (env && turnCustody(options, params.turnRunId) !== 'daemon')
      await assertClaudeSettingsUsable(cwd, env.projectEnv).catch(
        (error: unknown) => {
          throw error instanceof ClaudeSettingsFileRefusedError
            ? new DaemonAgentTurnRefusedError(error.message)
            : error;
        },
      );
    return env;
  };
  if (!turnEnvironment) return checked({ variables: {} });
  const read = await untilAborted(
    () =>
      turnEnvironment(params, signal).catch((error: unknown) => {
        if (error instanceof DaemonAgentTurnRefusedError) return error;
        throw error;
      }),
    signal,
  );
  if (read instanceof DaemonAgentTurnRefusedError) throw read;
  return read && checked(read);
}

function mayRunSkillCommands(
  { sentByPerson }: Pick<ClaudeTurnEnv, 'sentByPerson'>,
  { scope, turnRunId, launch }: WorkerAgentTurnRunParams,
  custody: CanopyAgentCustodyMode,
): boolean {
  return (
    sentByPerson &&
    custody !== 'daemon' &&
    launch?.mode.planMode !== true &&
    !isBotProjectId(scope.workspaceId) &&
    !isWorkflowAssistantProject(scope.workspaceId) &&
    !isDaemonScopedRun(turnRunId)
  );
}

function claudeLeftOutNotices(
  { sentByPerson }: Pick<ClaudeTurnEnv, 'sentByPerson'>,
  { scope, turnRunId }: Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId'>,
  custody: CanopyAgentCustodyMode,
  save: SaveClaudeLeftOutNotice | undefined,
): ClaudeLeftOutNotices | undefined {
  return !save ||
    custody === 'daemon' ||
    isWorkflowAssistantProject(scope.workspaceId) ||
    isDaemonScopedRun(turnRunId)
    ? undefined
    : createClaudeLeftOutNotices(
        scope,
        turnRunId,
        save,
        sentByPerson || isBotProjectId(scope.workspaceId),
      );
}

function claudeTurnMode(
  options: Pick<DaemonClaudeTurnHarnessOptions, 'storedMode'>,
  { scope, turnRunId }: Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId'>,
  launch: Pick<WorkerAgentTurnLaunch, 'approval' | 'mode'>,
): DaemonClaudeTurnMode {
  return createDaemonClaudeTurnMode({
    readStored: () => Promise.resolve(options.storedMode?.(scope)),
    admitted: launch.approval.mode,
    restricted: launch.mode.planMode === true || isDaemonScopedRun(turnRunId),
  });
}

function withLaunchSettings(
  options: Pick<DaemonClaudeTurnHarnessOptions, 'agentCustody'>,
  { workspaceId }: Pick<WorkerAgentTurnScope, 'workspaceId'>,
  sdk: QueryOptions,
  payer: ClaudeTurnPayer,
  {
    localMemoryEnabled,
    claudeModAdmissions,
    claudeModsDisabled,
    claudeProjectServerAdmissions,
  }: Pick<
    PreferencesData,
    | 'localMemoryEnabled'
    | 'claudeModAdmissions'
    | 'claudeModsDisabled'
    | 'claudeProjectServerAdmissions'
  >,
  {
    homeMcpVariables,
    claudeFolder,
    ownServerVariables,
    sentByPerson,
    withoutProxySignIn,
  }: Pick<
    ClaudeTurnEnv,
    | 'homeMcpVariables'
    | 'claudeFolder'
    | 'ownServerVariables'
    | 'sentByPerson'
    | 'withoutProxySignIn'
  >,
  onLeftOut?: ClaudeLeftOutNotices['parts'],
  agentSettings?: Pick<ClaudeSessionSettings, 'leavesOutProject'>,
): QueryOptions {
  if (claudeFolder !== undefined) sdk = inClaudeFolder(sdk, claudeFolder);
  const ownPlugins = {
    admissions: claudeModAdmissions,
    modsDisabled: claudeModsDisabled,
    ...(sentByPerson && { serverAdmissions: claudeProjectServerAdmissions }),
  };
  const homeMcp =
    options.agentCustody !== 'daemon' && homeMcpVariables
      ? claudeHomeMcp(sdk.cwd ?? '.', sdk.env ?? {}, ownPlugins)
      : undefined;
  const onlyDelisted = sentByPerson && !isBotProjectId(workspaceId);
  if (options.agentCustody !== 'daemon' && !onlyDelisted)
    onLeftOut?.(
      claudePartsLeftOut(
        sdk,
        ownPlugins,
        homeMcp,
        {
          ...homeMcpVariables,
          ...ownServerVariables,
        },
        agentSettings?.leavesOutProject(),
      ),
    );
  const launched =
    options.agentCustody === 'daemon'
      ? withClaudeApprovalFallback(sdk)
      : withClaudeProjectSettings(sdk, {
          localMemoryEnabled: localMemoryEnabled === true,
          leased: payer.leasedRoute !== undefined,
          skillsRunNoShell: true,
          runsNoSchedules: isBotProjectId(workspaceId),
          ownPlugins,
          ...(onlyDelisted &&
            onLeftOut && {
              onDelistedPlugins: (plugins): void =>
                onLeftOut({ plugins, variables: [] }),
            }),
          ...(payer.routeEnv && { routeEnv: payer.routeEnv }),
          ...(homeMcpVariables && {
            ...(homeMcp && { homeMcp }),
            homeMcpVariables,
            ...(ownServerVariables && { ownServerVariables }),
          }),
        });
  return withoutProxySignIn
    ? withClaudeSettingsEnvironment(launched, {
        env: scopedClaudeSettingsEnvironment(claudeSettingsEnvironments(sdk), {
          os: hostOperatingSystem(),
          paysItself:
            payer.leasedRoute === undefined && payer.routeEnv === undefined,
        }),
        proxyAuthHelper: '',
      })
    : launched;
}

function claudeHostInventory({
  agentCustody,
  readInventory,
}: Pick<
  DaemonClaudeTurnHarnessOptions,
  'agentCustody' | 'readInventory'
>): Pick<DaemonClaudeHostTurn, 'readInventory'> {
  return agentCustody === 'daemon' || !readInventory ? {} : { readInventory };
}

export function keptClaudeChatOf(scope: WorkerAgentTurnScope): KeptClaudeChat {
  return {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
}

export function keptToolGate(
  kind: 'hook' | 'ask',
  turn: BoundTurn | undefined = bound?.turns.getStore(),
): Promise<KeptClaudeToolDecision> | undefined {
  if (!turn?.ended?.aborted) return undefined;
  if (!turn.keptChat)
    return Promise.resolve({
      allow: false,
      reason: DAEMON_CLAUDE_KEPT_NO_SESSION,
    });
  return daemonClaudeKeptSessions().toolCheck(turn.keptChat, kind);
}

const ASK_TOOL = 'AskUserQuestion';

let bound:
  | {
      readonly dataDir: string;
      readonly turns: AsyncLocalStorage<BoundTurn>;
      using: Pick<DaemonClaudeTurnHarnessOptions, 'secrets'>;
    }
  | undefined;

function installOnce(
  options: DaemonClaudeTurnHarnessOptions,
): AsyncLocalStorage<BoundTurn> {
  const { dataDir } = options;
  loadDaemonClaudeModels();
  if (bound) {
    if (bound.dataDir !== dataDir)
      throw new DaemonClaudeHostPortRefusedError('install');
    bound.using = options;
    return bound.turns;
  }
  if (hasClaudeRuntimeHostPort())
    throw new DaemonClaudeHostPortRefusedError('install');
  const turns = new AsyncLocalStorage<BoundTurn>();
  const route = (member: string): PluginFreeCanopyRoute => {
    const turn = turns.getStore();
    if (!turn) throw new DaemonClaudeHostPortRefusedError(member);
    return turn.route;
  };
  const ports = createDaemonClaudeHostPorts({
    ...(options.ownedChildAddon && {
      windowsStdio: createWindowsStdioPort(options.ownedChildAddon),
    }),
    dataDir,
    log: { warn: () => undefined, error: () => undefined },
    readers: createAgentHostClaudeLaunchReaders(),
    isolation: pluginFreeSession,
    turnFrames: {
      ingestProviderEventWithResult: () =>
        Promise.resolve({
          outcome: 'not_ingested',
          reason: 'chat_state_not_composed',
          published: false,
        }),
    },
    turn: () => turns.getStore()?.host,
    readPreferences: () => {
      const turn = turns.getStore();
      if (!turn) throw new DaemonClaudeHostPortRefusedError('readPreferences');
      return Promise.resolve(turn.preferences);
    },
    ambientSecretDenyRules: () => bound?.using.secrets?.guard.denyRules() ?? [],
    secrets: () => bound?.using.secrets,
    ambientSecretEnv: () => {
      const turn = turns.getStore();
      if (!turn || turn.host.withoutSecrets) return {};
      const { workspaceId, worktreeId, chatId } = turn.scope;
      return daemonAmbientEnv({ projectId: workspaceId, worktreeId, chatId });
    },
    stopped: harnessStopped,
    onProcess: (exited) => {
      const turn = turns.getStore();
      if (!turn) return;
      const running = runningClaudes.get(turn) ?? new Set<Promise<void>>();
      runningClaudes.set(turn, running.add(exited));
      void exited.then(() => running.delete(exited));
    },
    mcpHttpProxy: narrow<ClaudeMcpHttpProxyService>('mcpHttpProxy', {
      registerCanopyWorktreeSessionRoute: () =>
        Promise.resolve(route('registerCanopyWorktreeSessionRoute').url),
      getCanopyWorktreeMcpUrl: () => route('getCanopyWorktreeMcpUrl').url,
      getCanopyWorktreeUiMcpUrl: () => route('getCanopyWorktreeUiMcpUrl').url,
      unregisterRoutesForSession: () => undefined,
      unregisterCanopyWorktreeSessionRoute: () => undefined,
    }),
  });
  installDaemonAgentSessionHost(
    {
      readPreferences: () => {
        const turn = turns.getStore();
        return turn && Promise.resolve(turn.preferences);
      },
      publishClaudeModSurfacePush: (update) => {
        const turn = turns.getStore();
        if (
          turn &&
          update.projectId === turn.scope.workspaceId &&
          update.worktreeId === turn.scope.worktreeId &&
          update.chatId === turn.scope.chatId
        )
          turn.publishClaudeModSurfacePush?.(update);
      },
    },
    daemonAgentSessionRuntime,
  );
  configureClaudeRuntimeHostPort(ports.runtime);
  installHostedClaudeSdkAttempt((options) => {
    const turn = turns.getStore();
    if (!turn) throw new DaemonClaudeHostPortRefusedError('sdkAttempt');
    if (harnessStopped())
      throw new DaemonClaudeHostPortRefusedError('sdkAttempt.stopped');
    const isolated = turn.isolate(options);
    const {
      claudeModAdmissions,
      claudeModsDisabled,
      claudeProjectServerAdmissions,
    } = turn.preferences;
    const gated = turn.runsSkillCommands();
    const ownPlugins = {
      admissions: claudeModAdmissions,
      modsDisabled: claudeModsDisabled,
      ...(gated && { serverAdmissions: claudeProjectServerAdmissions }),
    };
    const hookTimeoutS = daemonClaudeHookTimeoutS(
      turn.approvals ? null : undefined,
    );
    const checked = failClosedSdkOptions(
      gated
        ? isolated
        : withClaudeSkillCommandNotes(
            isolated,
            ownPlugins,
            (text) => turn.hide(text)?.value,
            turn.onSkillCommandsLeftOut,
          ),
      turn.agentCustody,
      undefined,
      turn.planMode,
      hookTimeoutS,
      turn.promptSuggestions,
      turn.proposePlan,
    );
    return gated
      ? withGatedClaudeSkillCommands(checked, ownPlugins, {
          isOpen: () => turn.runsSkillCommands(),
          onClosed: turn.onSkillCommandsLeftOut,
          timeoutS: hookTimeoutS,
        })
      : checked;
  });
  bound = { dataDir, turns, using: options };
  return turns;
}

type ApprovalSession = ReturnType<
  AgentInterfacePort['broker']['createApprovalSession']
>;

function isOwnAsk(
  turn: BoundTurn | undefined,
  check: Parameters<ApprovalSession['check']>[0],
): boolean {
  const asks = turn?.asks();
  return (
    asks !== undefined &&
    check.kind === 'mcp' &&
    check.server === asks &&
    check.tool === ASK_TOOL
  );
}

function isBotWatch(
  turn: BoundTurn,
  check: Parameters<ApprovalSession['check']>[0],
): boolean {
  return (
    isBotProjectId(turn.scope.workspaceId) &&
    check.kind === 'mcp' &&
    check.server === turn.asks() &&
    check.tool === BOT_DAEMON_TOOL_RULES.watch_command.name
  );
}

const denyAll = narrow<ApprovalSession>('approvalSession', {
  check: (check) =>
    Promise.resolve(
      isOwnAsk(bound?.turns.getStore(), check)
        ? { decision: 'allow' as const }
        : {
            decision: 'deny' as const,
            message: DAEMON_CLAUDE_APPROVAL_UNAVAILABLE,
          },
    ),
  setMode: () => undefined,
  reevaluatePendingApprovals: () => Promise.resolve(),
  invalidatePending: () => undefined,
  fileWriteNarrowingInFlight: () => false,
  dispose: () => undefined,
});

const runningClaudes = new WeakMap<BoundTurn, Set<Promise<void>>>();

const chatSlots = new Map<string, Promise<boolean>>();

function holdChatSlot(chatKey: string, slot: Promise<boolean>): void {
  chatSlots.set(chatKey, slot);
  void slot.then(() => {
    if (chatSlots.get(chatKey) === slot) chatSlots.delete(chatKey);
  });
}

const preparedSlots = new Map<string, (tornDown: boolean) => void>();

let harnessStopFlag = false;

const teardownDeadlines = new Set<{ readonly at: number }>();

function harnessStopped(): boolean {
  const now = performance.now();
  for (const deadline of teardownDeadlines)
    if (now >= deadline.at) harnessStopFlag = true;
  return harnessStopFlag;
}

function tornDownBy(
  teardown: Promise<void> | undefined,
  deadlineMs: number,
): Promise<boolean> {
  if (!teardown) return Promise.resolve(true);
  const deadline = { at: performance.now() + deadlineMs };
  teardownDeadlines.add(deadline);
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (inTime: boolean): void => {
      clearTimeout(timer);
      teardownDeadlines.delete(deadline);
      if (!inTime) harnessStopFlag = true;
      resolve(inTime);
    };
    const expire = (ms: number): void => {
      timer = setTimeout(() => {
        const left = deadline.at - performance.now();
        if (left > 0) expire(Math.ceil(left));
        else end(false);
      }, ms);
      timer.unref?.();
    };
    expire(deadlineMs);
    void teardown.then(() => end(performance.now() < deadline.at));
  });
}

function approvalSessionFor(input: Record<string, unknown>): ApprovalSession {
  const turn = bound?.turns.getStore();
  const approvals = turn?.approvals;
  const { projectId, worktreeId, chatId } = input;
  if (
    !bound ||
    !turn ||
    !approvals ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string'
  )
    return denyAll;
  const session = createDaemonChatTurnApprovalSession({
    port: approvals.port,
    turn: approvals.turn,
    projectId,
    worktreeId,
    chatId,
    workspaceRoot: approvals.cwd,
    provider: 'claude',
    waitsForAnswer: isBotProjectId(projectId),
    ...(turn.host.leasedRoute === 'ollama' && { shownProvider: 'ollama' }),
    policy: daemonTurnApprovalPolicy({
      dataRoot: bound.dataDir,
      workspaceId: projectId,
      cwd: approvals.cwd,
      mode: approvals.mode,
    }),
    sessionRules: [],
    hide: turn.hide,
    selfAnswered: (check) => isOwnAsk(turn, check) || isBotWatch(turn, check),
    promptOpen: markPromptOpen,
  });
  const forgetSecrets = noteDaemonSecretApprovals(
    { projectId, worktreeId, chatId },
    { session, mode: approvals.mode },
  );
  return narrow<ApprovalSession>('approvalSession', {
    check: (check, display) => {
      const promptKey = display.toolUseId ?? hookPromptKeys.getStore();
      return session.check(check, {
        ...display,
        ...(promptKey !== undefined && { promptKey }),
      });
    },
    setMode: () => void session.reevaluatePendingApprovals(),
    reevaluatePendingApprovals: () => session.reevaluatePendingApprovals(),
    invalidatePending: () => session.invalidatePending(),
    fileWriteNarrowingInFlight: () => false,
    dispose: () => {
      forgetSecrets();
      session.dispose();
    },
  });
}

const interfacePort = narrow<AgentInterfacePort>('interfacePort', {
  broker: narrow<AgentInterfacePort['broker']>('broker', {
    createApprovalSession: approvalSessionFor,
  }),
  publishPromptSuggestion: (target, data) => {
    const turn = bound?.turns.getStore();
    if (
      !turn ||
      target.projectId !== turn.scope.workspaceId ||
      target.worktreeId !== turn.scope.worktreeId ||
      target.chatId !== turn.scope.chatId ||
      !turn.suggests(data.turnUserMessageId)
    )
      return;
    offerDaemonPromptSuggestion(
      {
        ...keptClaudeChatOf(turn.scope),
        turnUserMessageId: data.turnUserMessageId,
        text: data.text,
      },
      turn.hide,
    );
    turn.onSuggested?.();
  },
});

export function claudeTurnProvider(
  payer: Pick<ClaudeTurnPayer, 'leasedRoute' | 'sdkModel'>,
  model: string | null,
): ClaudeCodeProvider {
  if (!payer.leasedRoute) return new ClaudeCodeProvider();
  if (payer.leasedRoute === 'ollama')
    return new ClaudeCodeProvider({
      providerType: 'ollama',
      prepareInvocation: (moved, reason) => {
        const next = reason === 'model-change' ? moved : model;
        if (!next || !isOllamaModel(next))
          return Promise.reject(new Error('This chat needs an Ollama model.'));
        return Promise.resolve({
          providerType: 'ollama' as const,
          sdkModel: ollamaModelName(next).trim(),
        });
      },
    });
  const started = payer.sdkModel ?? model ?? undefined;
  return new ClaudeCodeProvider({
    prepareInvocation: (moved, reason) => {
      const sdkModel =
        reason === 'model-change' && payer.leasedRoute === 'account_proxy'
          ? moved
          : started;
      return Promise.resolve({
        providerType: 'claude' as const,
        ...(sdkModel !== undefined && { sdkModel }),
      });
    },
  });
}

type AgentSession = ReturnType<AgentProvider['createSession']>;

class ClaudeNarrowingRefusedError extends Error {
  constructor(readonly refusal: unknown) {
    super("Claude didn't take the stricter approval mode.");
    this.name = 'ClaudeNarrowingRefusedError';
  }
}

function leftLooser(error: unknown): boolean {
  return error instanceof ClaudeNarrowingRefusedError;
}

interface TurnSession {
  readonly session: AgentSession;
  readonly follow: () => Promise<void>;
}

function turnRulesDeny(
  { approvals }: Pick<DaemonClaudeTurnHarnessOptions, 'approvals'>,
  { leasedRoute }: Pick<ClaudeTurnPayer, 'leasedRoute'>,
  scope: WorkerAgentTurnScope,
): (() => Promise<boolean>) | undefined {
  return leasedRoute === 'ollama'
    ? (): Promise<boolean> => rulesDenyInFullAccess(approvals, scope)
    : undefined;
}

function createTurnSession(
  sessionOptions: Omit<AgentSessionOptions, 'approvalMode'>,
  onEvent: (data: unknown) => void,
  mode: () => DaemonClaudeTurnMode,
  provider: ClaudeCodeProvider,
  rulesDeny?: () => Promise<boolean>,
): TurnSession {
  const { projectId, worktreeId, chatId, cwd } = sessionOptions;
  const chat = { projectId, worktreeId, chatId };
  const session = provider.createSession(
    { ...sessionOptions, approvalMode: 'ask' },
    guardDaemonTurnEvents(bound?.using.secrets, chat, cwd, onEvent),
    interfacePort,
  );
  const forgetStop = noteDaemonSecretStop(chat, () => {
    void interruptClaudeSessionForStop(session).catch(() => undefined);
  });
  const destroy = session.destroy.bind(session);
  const boundTurn = bound?.turns.getStore();
  session.destroy = async (...args): Promise<void> => {
    forgetStop();
    try {
      await destroy(...args);
    } finally {
      const running = boundTurn && runningClaudes.get(boundTurn);
      if (running) await Promise.all(running);
    }
  };
  const apply = session.setApprovalMode.bind(session);
  let applied: ApprovalMode = 'ask';
  let inSession: ApprovalMode = 'ask';
  const sessionMode = (wanted: ApprovalMode, denies: boolean): ApprovalMode => {
    if (wanted !== 'full-access' || !denies) return wanted;
    if (applied === wanted && inSession !== wanted) return inSession;
    return inSession === 'auto' ? 'ask' : 'auto';
  };
  const follow = async (): Promise<void> => {
    const turn = mode();
    const denies =
      rulesDeny && turn.current() === 'full-access' ? await rulesDeny() : false;
    const wanted = turn.current();
    const next = sessionMode(wanted, denies);
    try {
      await apply(next);
      inSession = next;
    } catch (error) {
      if (isApprovalModeDowngrade(applied, wanted))
        throw new ClaudeNarrowingRefusedError(error);
      turn.keep(applied);
      throw error;
    }
    applied = wanted;
  };
  session.setApprovalMode = async (requested): Promise<void> => {
    const stored = mode().change(requested);
    await follow();
    await stored;
    await follow();
  };
  return { session, follow };
}

const CLI_MESSAGE_TYPES = new Set(['assistant', 'user', 'stream_event']);

function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null
    ? Reflect.get(data, key)
    : undefined;
}

function fits(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

function resumeTargetMissing(data: unknown, sessionId: string): boolean {
  if (
    field(data, 'type') !== 'result' ||
    field(data, 'subtype') !== 'error_during_execution' ||
    field(data, 'is_error') !== true ||
    field(data, 'num_turns') !== 0 ||
    field(data, 'parent_tool_use_id') != null
  )
    return false;
  const errors = field(data, 'errors');
  const reason = field(data, 'startup_failure_reason');
  return (
    (reason === undefined || reason === 'resume_target_not_found') &&
    Array.isArray(errors) &&
    errors.includes(`No conversation found with session ID: ${sessionId}`)
  );
}

function forkedTurn(fork: WorkerAgentTurnLaunch['session']['fork']): {
  readonly options: Pick<
    AgentSessionOptions,
    'claudeForkSession' | 'claudeForkResumeAt' | 'claudeForkToolResults'
  >;
  readonly isolate: (sdk: QueryOptions) => QueryOptions;
  readonly cutoffLost: () => boolean;
} {
  const resumeAt = fork?.resumeAt ?? null;
  let lost = false;
  return {
    options: {
      ...(fork?.forkSession === true && { claudeForkSession: true }),
      ...(resumeAt !== null && { claudeForkResumeAt: resumeAt }),
      ...(fork?.toolResults && { claudeForkToolResults: fork.toolResults }),
    },
    isolate: (sdk) => {
      if (
        resumeAt !== null &&
        (sdk.resumeSessionAt !== resumeAt || sdk.forkSession !== true)
      ) {
        lost = true;
        throw new Error("The fork's place in its source session is gone.");
      }
      return sdk;
    },
    cutoffLost: () => lost,
  };
}

function terminalPayload(data: unknown): unknown {
  if (fits(data)) return data;
  const [subtype, is_error, session_id, canopy_plan_handoff] = [
    'subtype',
    'is_error',
    'session_id',
    'canopy_plan_handoff',
  ].map((key) => field(data, key));
  const ids = Object.fromEntries(
    [
      'canopy_turn_user_message_id',
      'canopy_wake_turn_id',
      'canopy_execution_turn_id',
    ].flatMap((key) => {
      const value = field(data, key);
      return typeof value === 'string' && value.length <= 4096
        ? [[key, value]]
        : [];
    }),
  );
  const continues = field(data, 'canopy_session_continues') === true;
  return {
    type: 'result',
    subtype,
    is_error,
    session_id,
    ...(canopy_plan_handoff === true && { canopy_plan_handoff }),
    ...ids,
    ...(continues && { canopy_session_continues: true }),
  };
}

export function createDaemonClaudeTurnHarness(
  options: DaemonClaudeTurnHarnessOptions,
): ClaudeHarness {
  const teardownMs =
    options.deadlines?.teardownMs ?? DAEMON_CLAUDE_TEARDOWN_DEADLINE_MS;
  const waitMs = options.deadlines?.waitMs ?? DAEMON_CLAUDE_TEARDOWN_WAIT_MS;
  const records =
    options.records && createDaemonClaudeTurnRecords(options.records);
  return {
    async prepare(params, signal) {
      const refusal = turnRefusal(params, {
        routes: options.routes,
        agentCustody: turnCustody(options, params.turnRunId),
      });
      if (refusal) return refusal;
      if (harnessStopped()) return DAEMON_CLAUDE_HOST_STOPPED;
      const keptChat = keptClaudeChatOf(params.scope);
      void endDaemonPromptSuggestionWait(keptChat);
      const kept = daemonClaudeKeptSessions();
      if (kept.wakeRunning(keptChat)) return DAEMON_CLAUDE_CHAT_BUSY;
      const runnable =
        params.launch?.prompt.blocks.every((block) => block.type === 'text') ===
        true;
      if (kept.isKept(keptChat) && runnable && kept.hasLiveWork(keptChat))
        return DAEMON_CLAUDE_CHAT_BUSY;
      if (kept.isKept(keptChat) && runnable)
        await kept.end(
          keptChat,
          params.launch?.mode.planMode === true ? 'plan' : 'new-session',
        );
      const { turnRunId } = params;
      const chatKey = JSON.stringify(params.scope);
      const previous = chatSlots.get(chatKey);
      const tornDown = previous
        ? await untilAborted(() => previous, signal, waitMs)
        : true;
      if (harnessStopped() || tornDown === false)
        return DAEMON_CLAUDE_HOST_STOPPED;
      const current = chatSlots.get(chatKey);
      if (
        tornDown === null ||
        signal.aborted ||
        (current !== undefined && current !== previous) ||
        preparedSlots.has(turnRunId)
      )
        return DAEMON_CLAUDE_CHAT_BUSY;
      let free: (torn: boolean) => void = () => undefined;
      const slot = new Promise<boolean>((done) => {
        free = done;
      });
      holdChatSlot(chatKey, slot);
      preparedSlots.set(turnRunId, free);
      signal.addEventListener(
        'abort',
        () => {
          if (preparedSlots.get(turnRunId) !== free) return;
          preparedSlots.delete(turnRunId);
          free(true);
        },
        { once: true },
      );
      return null;
    },
    async run({
      params,
      session,
      claudeRouting,
      isolation,
      signal,
      emit,
      accepted,
      bindSteering,
      waits,
      delegation: delegationPort,
    }) {
      const { launch } = params;
      const custody = turnCustody(options, params.turnRunId);
      const serviceLogin = options.serviceLogin?.(params.turnRunId);
      const free = preparedSlots.get(params.turnRunId);
      if (!free) return 'failed';
      preparedSlots.delete(params.turnRunId);
      const scoped = isDaemonScopedRun(params.turnRunId);
      let teardown: Promise<void> | undefined;
      let waiting: Promise<void> | undefined;
      let payerLost = false;
      if (
        !launch ||
        !claudeRouting ||
        !isPluginFreeClaudeTurn(params) ||
        session.providerSessionId !== launch.session.providerSessionId ||
        !isAdmittedClaudeSession(launch.session) ||
        launch.mode.codexProposalMode !== null ||
        launch.prompt.blocks.some((block) => block.type !== 'text')
      ) {
        free(true);
        return 'failed';
      }
      try {
        const outcome = await runTurn(
          (pending) => {
            teardown = pending;
          },
          (pending) => {
            waiting = pending;
          },
        );
        if (payerLost)
          throw new DaemonAgentTurnRefusedError(DAEMON_TURN_PAYER_LOST_MESSAGE);
        return outcome;
      } catch (error) {
        if (error instanceof DaemonAgentTurnRefusedError) throw error;
        return 'failed';
      } finally {
        if (waiting) void waiting.then(() => free(!harnessStopped()));
        else void tornDownBy(teardown, teardownMs).then(free);
      }
      async function runTurn(
        tearingDown: (pending: Promise<void>) => void,
        awaitingSuggestion: (pending: Promise<void>) => void,
      ): Promise<Outcome> {
        if (!launch || !claudeRouting) return 'failed';
        const cwd = await untilAborted(
          () =>
            options
              .resolveCwd(params.scope, launch.cwdRootId)
              .then((root) => verifiedCwd(root)),
          signal,
        );
        if (!cwd || signal.aborted) return 'failed';
        const read = await untilAborted(
          () => options.readPreferences(),
          signal,
        );
        if (!read || signal.aborted) return 'failed';
        const turnEnv = await readClaudeTurnEnv(options, params, cwd, signal);
        if (!turnEnv || signal.aborted) return 'failed';
        const { projectEnv } = turnEnv;
        const payer = claudeTurnPayer(options, params, launch);
        if (!payer) {
          payerLost = true;
          return 'failed';
        }
        const mode = claudeTurnMode(options, params, launch);
        if (!(await untilAborted(() => mode.start(), signal))) return 'failed';
        const delegation = await openClaudeDelegation(
          delegationPort,
          params,
          signal,
        );
        if (signal.aborted) return 'failed';
        const turns = installOnce(options);
        const hide = daemonSecretHiding(
          options.secrets,
          keptClaudeChatOf(params.scope),
          cwd,
        );
        const ended = new AbortController();
        const active = (): boolean => !signal.aborted && !ended.signal.aborted;
        const toolTurn = {
          cwd,
          messageId: launch.prompt.messageId,
          signal,
          turnRunId: params.turnRunId,
        };
        const appToolGrants = createDaemonAppToolGrants({
          serverName:
            options.routes.serverNameFor?.(params.scope) ??
            options.toolsNamespace,
          turn: () => (active() ? toolTurn : undefined),
          mode: () => mode.current(),
        });
        const botToolGrants = createDaemonToolGrants(
          botTurnToolNames(options.toolsNamespace),
          {
            turn: () => (active() ? toolTurn : undefined),
            mode: () => mode.current(),
          },
        );
        const withoutSecrets = runsWithoutSecrets(params.turnRunId);
        const registration = options.routes.register(
          AbortSignal.any([signal, ended.signal]),
          waits && { requestUserAnswers: questionAnswers(waits, hide) },
          {
            ...keptClaudeChatOf(params.scope),
            cwdRootId: launch.cwdRootId,
            loadsMoreTools: true,
            ...(options.secrets &&
              !withoutSecrets &&
              payer.leasedRoute !== 'ollama' &&
              turnSecretToolsOf(params.turnRunId)),
            ...(payer.leasedRoute === 'ollama' && { hidesAnswers: hide }),
            active,
            turn: () => toolTurn,
            appToolGrants,
            botToolGrants,
            delegation: () => delegation,
            limit: async (call) => (await gate?.(call)) ?? null,
            workMessages: () => [launch.prompt.messageId],
          },
        );
        const route: PluginFreeCanopyRoute = {
          serverName:
            options.routes.serverNameFor?.(params.scope) ??
            options.toolsNamespace,
          type: 'http',
          url: registration.url,
          headers: { Authorization: registration.authorization },
        };
        const asks = (): string | undefined =>
          waits && !signal.aborted && !ended.signal.aborted
            ? route.serverName
            : undefined;
        const forked = forkedTurn(launch.session.fork);
        const running = AbortSignal.any([signal, ended.signal]);
        const approvalTurn = {
          turnRunId: params.turnRunId,
          signal: running,
          messageId: launch.prompt.messageId,
        };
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
          () => mode.current(),
        );
        const commandsOfSkills = mayRunSkillCommands(turnEnv, params, custody);
        const leftOut = claudeLeftOutNotices(
          turnEnv,
          params,
          custody,
          options.saveLeftOutNotice,
        );
        const localMemoryEnabled = read.localMemoryEnabled === true;
        const turnHost: DaemonClaudeHostTurn = {
          routing: claudeRouting,
          owner: payer.owner,
          nativeAuthenticated: !payer.leasedRoute,
          modelPermitted: true,
          localMemoryEnabled,
          projectEnv,
          ...claudeHostInventory({ ...options, agentCustody: custody }),
          ...(records && {
            records: records.ofTurn(params.turnRunId),
          }),
          ...(payer.routeEnv && { routeEnv: payer.routeEnv }),
          ...(payer.leasedRoute && { leasedRoute: payer.leasedRoute }),
          ...(withoutSecrets && { withoutSecrets: true as const }),
          ...(scoped && { withoutProxySignIn: true as const }),
          ...(registration.ledger && { ledger: registration.ledger }),
          botModeToolRefusal: bindClaudeBotTools(
            params.scope,
            options.checkBotTool,
            running,
            () => !harnessStopped(),
            () => {
              const server = asks();
              return server === undefined
                ? undefined
                : `mcp__${server}__${ASK_TOOL}`;
            },
            starter,
            custody,
            () => botTurn,
            () => gate,
          ),
        };
        const keptLife = new AbortController();
        const sessionHost: DaemonClaudeHostTurn = {
          routing: claudeRouting,
          owner: payer.owner,
          nativeAuthenticated: !payer.leasedRoute,
          ...(payer.leasedRoute && { leasedRoute: payer.leasedRoute }),
          modelPermitted: true,
          localMemoryEnabled,
          ...(scoped && { withoutProxySignIn: true as const }),
          botModeToolRefusal: bindClaudeBotTools(
            params.scope,
            options.checkBotTool,
            keptLife.signal,
            () => !harnessStopped(),
            () => undefined,
            starter,
            custody,
            () => botTurn,
            () => gate,
          ),
        };
        const suggestions = daemonPromptSuggestionsWanted(params.turnRunId);
        const prefs = { ...read, promptSuggestionsEnabled: suggestions };
        let suggested = false;
        const agentSettings =
          options.agentSettings &&
          createClaudeSessionSettings({
            gate: options.agentSettings,
            folder: cwd,
            hasBackgroundWork: () => work.background(),
            onIdleChange: () => {
              const holder = daemonClaudeKeptSessions();
              const chat = keptClaudeChatOf(params.scope);
              if (port)
                void Promise.resolve(
                  holder.isOwnAgent(chat, port)
                    ? holder.end(chat, 'agent-settings')
                    : port.destroy(),
                ).catch(() => undefined);
            },
            tell: createClaudeSettingsNotice(
              params.scope,
              params.turnRunId,
              options.saveLeftOutNotice,
            ),
          });
        const turn: BoundTurn = {
          agentCustody: custody,
          scope: params.scope,
          publishClaudeModSurfacePush: options.publishClaudeModSurfacePush,
          get route(): PluginFreeCanopyRoute {
            if (ended.signal.aborted)
              throw new DaemonClaudeHostPortRefusedError('route.afterTurn');
            return route;
          },
          get preferences(): PreferencesData {
            if (ended.signal.aborted)
              throw new DaemonClaudeHostPortRefusedError(
                'preferences.afterTurn',
              );
            return prefs;
          },
          get host(): DaemonClaudeHostTurn {
            return ended.signal.aborted ? sessionHost : turnHost;
          },
          isolate: (sdk) =>
            withLaunchSettings(
              { agentCustody: custody },
              params.scope,
              withoutNativeDelegation(
                {
                  ...forked.isolate(sdk),
                  ...isolation.tools.isolateSdkOptions(sdk, route),
                },
                delegation,
              ),
              payer,
              read,
              turnEnv,
              leftOut?.parts,
              agentSettings,
            ),
          ...(leftOut && { onSkillCommandsLeftOut: leftOut.skillCommands }),
          planMode: launch.mode.planMode === true,
          runsSkillCommands: () =>
            commandsOfSkills &&
            !running.aborted &&
            mode.current() === 'full-access',
          ...(options.proposePlan && {
            proposePlan: async (input) => {
              const plan = hide(input)?.value;
              return (
                isRecord(plan) &&
                (await options.proposePlan?.({
                  scope: params.scope,
                  turnRunId: params.turnRunId,
                  input: plan,
                })) === true
              );
            },
          }),
          promptSuggestions: suggestions,
          hide,
          suggests: (turnUserMessageId) =>
            suggestions &&
            turnUserMessageId === launch.prompt.messageId &&
            !keptLife.signal.aborted,
          onSuggested: () => {
            suggested = true;
          },
          asks,
          approvedCall: (call) => {
            appToolGrants.note(call);
            botToolGrants.note(call);
          },
          ...(options.approvals && {
            approvals: {
              port: options.approvals,
              turn: () => (running.aborted ? undefined : approvalTurn),
              cwd,
              mode: () => mode.current(),
            },
          }),
          ended: ended.signal,
          keptChat: keptClaudeChatOf(params.scope),
        };
        const work = new ClaudeLiveWork();
        let port: KeptClaudeAgent | undefined;
        let settled: Outcome | undefined;
        let stopped = false;
        let endsAtStop = 0;
        let liveMode: WorkerAgentApprovalMode | undefined = mode.current();
        const { providerSessionId } = launch.session;
        const model = params.model ?? launch.model.selectedModelId;
        const sessionModel = claudeSessionModel(options, payer, model);
        const instructions = withDelegationGuidance(
          launch.instructions,
          delegation,
        );
        const systemPromptAppend = pluginFreeSystemPromptAppend(
          instructions,
          providerSessionId !== null,
        );
        const sessionOptions: Omit<AgentSessionOptions, 'approvalMode'> = {
          cwd,
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
          chatId: params.scope.chatId,
          providerType: payer.leasedRoute === 'ollama' ? 'ollama' : 'claude',
          executionHarness: 'claude',
          assistantMode: 'default',
          planMode: turn.planMode,
          ...(providerSessionId !== null && {
            sdkSessionId: providerSessionId,
          }),
          ...forked.options,
          ...(sessionModel !== null && { model: sessionModel }),
          ...((launch.model.quick || launch.model.thinkingLevel !== null) && {
            thinkingLevel:
              launch.model.quick?.thinkingLevel ??
              launch.model.thinkingLevel ??
              undefined,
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
          rtkEnabled: turnRtkEnabled(launch, read),
          interfaceTools: [],
          accountProxyRouting: 'off',
          ...(keepsNoProviderSession(params.scope) && {
            nativeHistory: UNSAVED_PROVIDER_SESSION,
          }),
          ...(agentSettings && { agentSettings }),
        };
        let agent: AgentSession | undefined;
        let spawnAccount: string | undefined;
        let spawnOwnKey: string | undefined;
        let spawnSettings: DaemonClaudeLiveSettings | undefined;
        let unlisten: (() => void) | undefined;
        let handedOff = false;
        let leaseHold: DaemonTurnLeaseHold | undefined;
        let failTurn: (() => void) | undefined;
        let destroying: Promise<void> | undefined;
        const destroyAgent = (): Promise<void> => {
          if (destroying) return destroying;
          const reading = records?.contextRead(params.turnRunId);
          destroying = (
            reading ? claudeRecordsAtMost(reading) : Promise.resolve()
          )
            .then(async () => {
              await agent?.destroy();
            })
            .catch(() => undefined);
          releaseLeaseAfter(leaseHold, destroying, teardownMs);
          return destroying;
        };
        const followUps = createClaudeFollowUps({
          withdraw: (attemptId) => agent?.withdrawSteeringInput?.(attemptId),
          mayReturn: (messageId) =>
            followUpMayReturn(options, params.scope, messageId),
          waitMs: options.deadlines?.takeBackMs,
        });
        let readsLate = false;
        const handOffWork = (): void => {
          const session = agent;
          const holder = daemonClaudeKeptSessions();
          const chat = keptClaudeChatOf(params.scope);
          if (
            !handedOff &&
            !scoped &&
            session &&
            port &&
            !keptLife.signal.aborted &&
            holder.isOwnAgent(chat, port) &&
            liveMode !== undefined &&
            (work.live() || readsLate) &&
            !harnessStopped() &&
            session.isDisposed?.() !== true
          ) {
            handedOff = true;
            holder.keep(chat, port, {
              afterTurnRunId: params.turnRunId,
              launchKey: `plugin-free:${params.turnRunId}`,
              approvalMode: liveMode,
              work,
              account: spawnAccount,
              ownKey: spawnOwnKey,
              leased: payer.leasedRoute !== undefined,
              ...(spawnSettings && { settings: spawnSettings }),
              stopped: stopped && work.rootEnds === endsAtStop,
            });
          }
        };
        bindSteering?.({
          setApprovalMode: async (requested) => {
            if (!agent || running.aborted || liveMode === undefined)
              throw new Error('No live session.');
            liveMode = undefined;
            try {
              await agent.setApprovalMode(requested);
            } catch (error) {
              if (!leftLooser(error)) {
                liveMode = mode.current();
                throw error;
              }
              failTurn?.();
              if (!(await tornDownBy(destroyAgent(), teardownMs))) throw error;
              return;
            }
            liveMode = mode.current();
          },
          target: () => agent?.getSteeringTarget?.(),
          steer: ({ text, attemptId, userMessageId, target }) => {
            const refusal = refusedSteer(
              text,
              attemptId,
              custody,
              options.agentCustody,
            );
            if (refusal) return Promise.resolve(refusal);
            const submit = agent?.submitSteeringInput?.bind(agent);
            if (!submit) return Promise.reject(new Error('No session.'));
            return followUps.submit(attemptId, userMessageId, () =>
              submit(text, attemptId, userMessageId, target),
            );
          },
          withdraw: (attemptId) =>
            agent?.withdrawSteeringInput?.(attemptId) ??
            Promise.resolve({ kind: 'unsupported', attemptId }),
        });
        const text = promptText(params);
        try {
          return await turns.run(turn, () =>
            runInAgentWorker(
              { kind: 'turn', runId: params.turnRunId },
              () =>
                new Promise<Outcome>((resolve) => {
                  let taken = false;
                  let answered = false;
                  let frames = 0;
                  let open = true;
                  const settle = (outcome: Outcome): void => {
                    if (!open) return;
                    open = false;
                    settled = outcome;
                    leftOut?.close();
                    unlisten?.();
                    ended.abort();
                    const later = followUps.letGo();
                    readsLate =
                      !stopped &&
                      (followUps.mayBeReadLater() || later.some(isInputPickup));
                    handOffWork();
                    resolve(outcome);
                    for (const data of later) onEvent(data);
                  };
                  failTurn = (): void => settle('failed');
                  const onEvent = (data: unknown): void => {
                    const holder = daemonClaudeKeptSessions();
                    const chat = keptClaudeChatOf(params.scope);
                    if (!open) {
                      if (port && holder.isOwnAgent(chat, port)) {
                        if (handedOff) holder.event(chat, data);
                        else {
                          holder.observe(chat, data);
                          handOffWork();
                        }
                      }
                      return;
                    }
                    if (followUps.holds(data)) return;
                    if (holder.holds(chat)) holder.observe(chat, data);
                    else work.observe(data);
                    if (forked.cutoffLost()) return settle('session_missing');
                    const type = field(data, 'type');
                    if (
                      providerSessionId !== null &&
                      resumeTargetMissing(data, providerSessionId)
                    )
                      return settle('session_missing');
                    const fromCli =
                      typeof field(data, 'session_id') === 'string';
                    answered ||= fromCli && CLI_MESSAGE_TYPES.has(String(type));
                    if (
                      !taken &&
                      (answered ||
                        claudeStartedMessage(data, launch.prompt.messageId))
                    ) {
                      taken = true;
                      accepted();
                      leftOut?.accepted();
                    }
                    const terminal =
                      type === 'result' &&
                      field(data, 'parent_tool_use_id') == null &&
                      claudeResultEnds(data, launch.prompt.messageId);
                    const completed =
                      frames > 0 &&
                      ((field(data, 'subtype') === 'success' &&
                        field(data, 'is_error') !== true) ||
                        field(data, 'canopy_plan_handoff') === true);
                    const finish = (): void => {
                      if (taken && (terminal || fits(data))) {
                        if (answered) frames += 1;
                        emit({
                          kind: 'transcript',
                          terminal,
                          payload: terminal ? terminalPayload(data) : data,
                        });
                      }
                      const steering = taken
                        ? agent?.getSteeringCapabilities?.()
                        : undefined;
                      if (steering) emit({ kind: 'steering', ...steering });
                      if (type === 'error') settle('failed');
                      else if (terminal)
                        settle(completed ? 'completed' : 'failed');
                    };
                    const finishWith = (
                      deliveries: readonly unknown[],
                    ): void => {
                      if (taken)
                        for (const payload of deliveries)
                          emit({
                            kind: 'transcript',
                            terminal: false,
                            payload,
                          });
                      finish();
                    };
                    if (
                      !(terminal || type === 'error') ||
                      !followUps.takeBack(finishWith)
                    )
                      finish();
                  };
                  if (harnessStopped()) return settle('failed');
                  if (payer.leaseId !== undefined) {
                    leaseHold = options.holdLease?.(params.turnRunId);
                    if (!leaseHold) {
                      payerLost = true;
                      return settle('failed');
                    }
                  }
                  spawnAccount = payer.leasedRoute
                    ? undefined
                    : daemonClaudeAccountNow(payer.claudeFolder?.path);
                  spawnOwnKey =
                    !payer.leasedRoute &&
                    !payer.claudeFolder &&
                    launch.routing?.userCredential === true
                      ? (daemonClaudeOwnKey.read(params.scope.workspaceId) ??
                        undefined)
                      : undefined;
                  const spawnLaunch = params.launch;
                  spawnSettings = spawnLaunch && {
                    reusable: false,
                    cwdRootId: spawnLaunch.cwdRootId,
                    model: params.model ?? spawnLaunch.model.selectedModelId,
                    thinkingLevel: spawnLaunch.model.thinkingLevel,
                    fullAccess: spawnLaunch.approval.mode === 'full-access',
                    planMode: spawnLaunch.mode.planMode === true,
                    deferredToolsAllowed:
                      spawnLaunch.capabilities.deferredToolsAllowed === true,
                    pluginIds: pluginPicksOf(isolation) ?? [],
                    agent: agentVersionOf(isolation),
                    ...(isBotProjectId(params.scope.workspaceId) && {
                      forPerson: turnEnv.fromPerson,
                    }),
                    account: spawnAccount,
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
                  };
                  const { session: created, follow } = createTurnSession(
                    sessionOptions,
                    onEvent,
                    () => mode,
                    claudeTurnProvider(payer, model),
                    turnRulesDeny(options, payer, params.scope),
                  );
                  agent = created;
                  void follow().catch(() => undefined);
                  port = {
                    destroy: (): unknown => {
                      keptLife.abort();
                      const tornDown = tornDownBy(destroyAgent(), teardownMs);
                      const chatKey = JSON.stringify(params.scope);
                      if (!chatSlots.has(chatKey))
                        holdChatSlot(chatKey, tornDown);
                      return tornDown;
                    },
                    interrupt: (): Promise<unknown> =>
                      interruptClaudeSessionForStop(created),
                    setApprovalMode: (requested): Promise<unknown> =>
                      created.setApprovalMode(requested),
                    isAlive: (): boolean =>
                      !keptLife.signal.aborted &&
                      created.isDisposed?.() !== true,
                    stopTask: (
                      taskId,
                    ): Promise<
                      'stopped' | 'already-finished' | 'session-ended'
                    > =>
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
                  };
                  daemonClaudeKeptSessions().begin(
                    keptClaudeChatOf(params.scope),
                    port,
                    {
                      work,
                      account: spawnAccount,
                      ownKey: spawnOwnKey,
                      leased: payer.leasedRoute !== undefined,
                      ...(spawnSettings && { settings: spawnSettings }),
                    },
                  );
                  const leasedPort = port;
                  leaseHold?.onLost(() => {
                    const holder = daemonClaudeKeptSessions();
                    const chat = keptClaudeChatOf(params.scope);
                    void (
                      holder.isOwnAgent(chat, leasedPort)
                        ? holder.end(chat, 'lease')
                        : Promise.resolve(leasedPort.destroy())
                    ).catch(() => undefined);
                  });
                  const cancelSession = (): void => {
                    stopped = true;
                    endsAtStop = work.rootEnds;
                    settle('failed');
                    if (scoped)
                      return void Promise.resolve()
                        .then(() => created.cancel())
                        .catch(() => undefined);
                    void interruptClaudeSessionForStop(created)
                      .then((stop) =>
                        stop.outcome === 'not-native-claude'
                          ? created.cancel()
                          : undefined,
                      )
                      .catch(() => created.cancel())
                      .catch(() => undefined);
                  };
                  if (signal.aborted) return cancelSession();
                  signal.addEventListener('abort', cancelSession, {
                    once: true,
                  });
                  unlisten = (): void =>
                    signal.removeEventListener('abort', cancelSession);
                  created.sendMessage(text, {
                    userMessageId: launch.prompt.messageId,
                    userInitiatedTurn: true,
                  });
                }),
            ),
          );
        } catch {
          return 'failed';
        } finally {
          unlisten?.();
          ended.abort();
          registration.close();
          if (!handedOff) handOffWork();
          const session = agent;
          if (
            !handedOff &&
            !scoped &&
            session &&
            liveMode === undefined &&
            work.live()
          )
            noticeDaemonClaudeWorkEnded(
              keptClaudeChatOf(params.scope),
              'approval-unknown',
            );
          if (
            !handedOff &&
            !scoped &&
            session &&
            port &&
            liveMode !== undefined &&
            suggestions &&
            settled === 'completed' &&
            !suggested &&
            !turn.planMode &&
            !signal.aborted &&
            !keptLife.signal.aborted &&
            !harnessStopped() &&
            session.isDisposed?.() !== true
          ) {
            const ending = port;
            const chat = keptClaudeChatOf(params.scope);
            daemonClaudeKeptSessions().release(chat, ending);
            awaitingSuggestion(
              awaitDaemonPromptSuggestion(chat, {
                turnUserMessageId: launch.prompt.messageId,
                destroy: () => ending.destroy(),
                ...(!payer.leasedRoute && {
                  account: (): ReturnType<typeof daemonClaudeAccount> =>
                    daemonClaudeAccount(payer.claudeFolder?.path),
                }),
              }),
            );
          } else if (!handedOff) {
            keptLife.abort();
            if (port)
              daemonClaudeKeptSessions().release(
                keptClaudeChatOf(params.scope),
                port,
              );
            tearingDown(destroyAgent());
          } else if (destroying) tearingDown(destroying);
        }
      }
    },
  };
}

export type DaemonClaudeBoundSession = BoundTurn;

export const daemonClaudeHarnessShared = Object.freeze({
  installOnce,
  turnCustody,
  turnRefusal,
  refusedSteer,
  promptText,
  harnessStopped,
  tornDownBy,
  untilAborted,
  chatSlots,
  createSession: createTurnSession,
  turnRulesDeny,
  turnEnv: readClaudeTurnEnv,
  projectServerAdmissionsIn: claudeProjectServerAdmissionsIn,
  leftLooser,
  field,
  fits,
  forkedTurn,
  terminalPayload,
  resumeTargetMissing,
  CLI_MESSAGE_TYPES,
  ASK_TOOL,
  turnMode: claudeTurnMode,
  withLaunchSettings,
  mayRunSkillCommands,
  leftOutNotices: claudeLeftOutNotices,
  hostInventory: claudeHostInventory,
  markPromptOpen,
});
