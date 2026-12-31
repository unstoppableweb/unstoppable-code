import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type {
  ProviderApprovalSessionHandle,
  ProviderApprovalSessionInput,
  ProviderCanopyWorktreeSessionRoute,
} from '@canopy/core-runtime/node/agent/providers/shared';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { cursorCanopyMcpServerNames } from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import { CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import {
  AGENT_SECRET_INJECTED_TOOL_KEYS,
  CANOPY_INJECTED_TOOL_REGISTRY,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentTurnHarness,
  questionAnswers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type {
  CanopyToolKey,
  CanopyToolRouteAccess,
} from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  WORKER_AGENT_CHAT_APP_TOOLS,
  WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES,
  type CanopyAgentCustodyMode,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  bindClaudeBotTools,
  botTurnOf,
  botTurnToolNames,
  ordinaryTurnStarter,
  type DaemonBotToolCheck,
  type DaemonTurnStarterReader,
  type HeldBotTurn,
} from './agent-claude-bot-tools';
import { narrow } from './agent-claude-host-ports';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import {
  createDaemonChatTurnApprovalSession,
  DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
  DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
} from './agent-claude-turn-approvals';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import {
  noteDaemonSecretApprovals,
  turnSecretToolsOf,
} from './agent-secret-turn-tools';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import type { DaemonCanopyTurnRoutes } from './canopy-tool-server';
import { botToolKeyOf } from './canopy-turn-bot-own-tools';
import {
  createDaemonAppToolGrants,
  createDaemonToolGrants,
} from './canopy-turn-interface-tools';
import type {
  DaemonTurnLedgerTools,
  DaemonTurnToolSession,
} from './canopy-turn-tools';
import type { ProjectTurnGate } from './project-turn-tools';

type RunInput = Parameters<DaemonAgentTurnHarness['run']>[0];
type Launch = NonNullable<WorkerAgentTurnRunParams['launch']>;
type ToolSurface = keyof typeof CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS;

export const REFUSED_TEXT_MAX = 1_000;

export interface SessionTurnAgent {
  readonly provider: 'opencode' | 'copilot';
  readonly name: string;
  readonly surface: ToolSurface;
  readonly coworkSurface: ToolSurface;
}

export interface SessionToolRoute {
  readonly token: string;
  readonly mainUrl: string;
  readonly uiUrl: string;
  readonly ledger?: DaemonTurnLedgerTools;
  bind(route: ProviderCanopyWorktreeSessionRoute): void;
  unbind(): void;
}

export interface SessionTurnOptions {
  readonly dataDir: string;
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly routes: DaemonCanopyTurnRoutes;
  readonly approvals?: DaemonChatTurnApprovalPort;
  readonly turnStarter?: DaemonTurnStarterReader;
  readonly checkBotTool?: DaemonBotToolCheck;
  readonly bots?: {
    readonly toolsNamespace: string;
    readonly botTurn: DaemonBotTurnReader;
  };
}

export function fits(payload: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(payload) ?? 'null') <=
      WORKER_AGENT_TURN_PAYLOAD_MAX_BYTES
    );
  } catch {
    return false;
  }
}

export function endPayload(data: Record<string, unknown>): unknown {
  if (fits(data)) return data;
  const { type, subtype, is_error, provider, usage, error } = data;
  const { canopy_turn_user_message_id } = data;
  return {
    type,
    subtype,
    is_error,
    provider,
    usage,
    canopy_turn_user_message_id,
    ...(typeof error === 'string' && {
      error: error.slice(0, REFUSED_TEXT_MAX),
    }),
  };
}

function settledWithin(
  work: Promise<void>,
  signal: AbortSignal,
  limitMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const end = (settled: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(settled);
    };
    const stop = (): void => end(false);
    const timer = setTimeout(stop, limitMs);
    timer.unref?.();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void work.then(() => end(true));
  });
}

export const promptText = ({ prompt }: Launch): string =>
  prompt.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n\n');

const SECRET_TOOLS: ReadonlySet<string> = new Set(
  AGENT_SECRET_INJECTED_TOOL_KEYS,
);
const APP_TOOLS: ReadonlySet<string> = new Set(WORKER_AGENT_CHAT_APP_TOOLS);

export function offeredTools(
  surface: ToolSurface,
  approves: boolean,
  secretTools: boolean,
): ReadonlySet<CanopyToolKey> {
  return new Set(
    CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[surface].filter(
      (key) =>
        (secretTools || !SECRET_TOOLS.has(key)) &&
        (approves || !APP_TOOLS.has(key)),
    ),
  );
}

export interface SessionTurnBot {
  readonly toolsNamespace: string;
  readonly held: HeldBotTurn;
}

export const NO_APP_ADVISOR_RUNTIME = narrow<
  NonNullable<AgentSessionOptions['appAdvisorRuntime']>
>('appAdvisorRuntime', {});

export function sessionTurnBotOf(
  { bots }: Pick<SessionTurnOptions, 'bots'>,
  scope: WorkerAgentTurnScope,
  messageId: string,
  unserved: string,
): SessionTurnBot | undefined {
  if (!isBotProjectId(scope.workspaceId)) return undefined;
  const held = bots && botTurnOf(bots, scope, messageId);
  if (!held) throw new DaemonAgentTurnRefusedError(unserved);
  return {
    toolsNamespace: bots.toolsNamespace,
    held: { ...held, ownToolsAskLater: true },
  };
}

export interface SessionTurnRoutes {
  readonly route: SessionToolRoute;
  readonly awaitingUser: () => void;
  close(): void;
}

export function openSessionTurnRoutes(
  agent: SessionTurnAgent,
  options: Pick<SessionTurnOptions, 'routes' | 'approvals'>,
  turn: {
    readonly input: RunInput;
    readonly launch: Launch;
    readonly cwd: string;
    readonly cowork: boolean;
    readonly mode: () => ApprovalMode;
    readonly running: AbortSignal;
    readonly bot?: SessionTurnBot;
    readonly hide: DaemonSecretHiding;
    readonly secretTools: boolean;
    readonly loadsMoreTools: boolean;
    readonly limit?: ProjectTurnGate;
  },
): SessionTurnRoutes {
  const { input, launch, cwd, running, bot, secretTools } = turn;
  const { scope } = input.params;
  const { waits } = input;
  const token = randomBytes(32).toString('base64url');
  let bound: ProviderCanopyWorktreeSessionRoute | undefined;
  const toolTurn = {
    cwd,
    messageId: launch.prompt.messageId,
    signal: input.signal,
    turnRunId: input.params.turnRunId,
  };
  const appToolGrants =
    options.approvals && !bot
      ? createDaemonAppToolGrants({
          turn: () => (running.aborted ? undefined : toolTurn),
          mode: turn.mode,
        })
      : undefined;
  const botToolGrants =
    bot &&
    createDaemonToolGrants(botTurnToolNames(bot.toolsNamespace), {
      turn: () => (running.aborted ? undefined : toolTurn),
      mode: turn.mode,
    });
  const authorizeOwn: CanopyToolRouteAccess['authorizeOwn'] =
    bot &&
    botToolGrants &&
    (async (name, args, { toolUseId, signal }): Promise<boolean> => {
      const key = botToolKeyOf(name);
      const allowed =
        key !== undefined &&
        (await bound?.authorizeToolCall?.(key, args, {
          requestId: toolUseId,
          signal,
        })) === true;
      if (allowed)
        botToolGrants.note({
          toolName: `${bot.held.toolPrefix}${name}`,
          input: args,
          toolUseId,
        });
      return allowed;
    });
  const access = (
    surface: Parameters<typeof offeredTools>[0],
  ): CanopyToolRouteAccess => {
    const offered = bot
      ? new Set<CanopyToolKey>()
      : offeredTools(surface, appToolGrants !== undefined, secretTools);
    return {
      token,
      ...(authorizeOwn && { authorizeOwn }),
      offers: (key) => offered.has(key),
      approved: ({ key, args, toolUseId }) => {
        if (surface !== 'native-sdk-ui' && offered.has(key))
          appToolGrants?.noteKey(key, args, toolUseId);
      },
      authorize: (key, args, call) =>
        bound?.authorizeToolCall?.(key, args, call) ?? Promise.resolve(false),
      answering: ({ requestId, toolUseId, result }) =>
        bound?.nativeToolResultDelivery?.({ requestId, toolUseId, result }),
    };
  };
  const awaitingUser = (): void => bound?.onAwaitingUser?.();
  const answers = waits && questionAnswers(waits, turn.hide);
  const session: DaemonTurnToolSession = {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
    cwdRootId: launch.cwdRootId,
    provider: agent.provider,
    ...(turn.loadsMoreTools && { loadsMoreTools: true }),
    supportsPreviewImages: () => bound?.supportsPreviewImages === true,
    active: () => !running.aborted,
    turn: () => toolTurn,
    ...(turn.limit && {
      limit: turn.limit,
      workMessages: () => [launch.prompt.messageId],
    }),
    ...(appToolGrants && { appToolGrants }),
    ...(secretTools && turnSecretToolsOf(input.params.turnRunId)),
    ...(botToolGrants && {
      botToolGrants,
      ...(agent.provider === 'opencode' && {
        smallImages: () => bound?.supportsPreviewImages !== true,
      }),
    }),
  };
  const main = options.routes.register(
    running,
    undefined,
    session,
    access(turn.cowork ? agent.coworkSurface : agent.surface),
  );
  let ui: ReturnType<DaemonCanopyTurnRoutes['register']>;
  try {
    ui = options.routes.register(
      running,
      answers && {
        requestUserAnswers: (questions, given): ReturnType<typeof answers> => {
          awaitingUser();
          return answers(questions, given);
        },
      },
      bot || secretTools ? session : undefined,
      access('native-sdk-ui'),
      undefined,
      'question',
    );
  } catch (error) {
    main.close();
    throw error;
  }
  return {
    awaitingUser,
    route: {
      token,
      mainUrl: main.url,
      uiUrl: ui.url,
      ...(main.ledger && { ledger: main.ledger }),
      bind: (route) => {
        bound = {
          ...route,
          ...(route.authorizeToolCall && {
            authorizeToolCall: AsyncLocalStorage.bind(route.authorizeToolCall),
          }),
          ...(route.nativeToolResultDelivery && {
            nativeToolResultDelivery: AsyncLocalStorage.bind(
              route.nativeToolResultDelivery,
            ),
          }),
        };
      },
      unbind: () => {
        bound = undefined;
      },
    },
    close: () => {
      bound = undefined;
      main.close();
      ui.close();
    },
  };
}

export function openSessionTurnApprovals(
  agent: SessionTurnAgent,
  options: SessionTurnOptions,
  turn: {
    readonly input: RunInput;
    readonly launch: Launch;
    readonly cwd: string;
    readonly running: AbortSignal;
    readonly mode: () => ApprovalMode;
    readonly awaitingUser: () => void;
    readonly bot?: SessionTurnBot;
    readonly hide: DaemonSecretHiding;
    readonly secretTools: boolean;
    readonly limit?: ProjectTurnGate;
  },
  given: ProviderApprovalSessionInput,
): ProviderApprovalSessionHandle {
  const { input, launch, cwd, running, mode } = turn;
  const { scope, turnRunId } = input.params;
  const asks = input.waits !== undefined;
  const askTool = CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question.displayName;
  const askServer = cursorCanopyMcpServerNames().ui;
  const port = options.approvals;
  const limitMs = Math.min(
    port?.promptMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
    given.promptTimeoutMs ?? DAEMON_CHAT_TURN_APPROVAL_PROMPT_MS,
  );
  const session =
    port &&
    createDaemonChatTurnApprovalSession({
      port: { ...port, promptMs: limitMs },
      turn: () =>
        running.aborted
          ? undefined
          : {
              turnRunId,
              signal: running,
              messageId: launch.prompt.messageId,
            },
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
      workspaceRoot: cwd,
      provider: agent.provider,
      policy: daemonTurnApprovalPolicy({
        dataRoot: options.dataDir,
        workspaceId: scope.workspaceId,
        cwd,
        mode,
      }),
      sessionRules: [],
      hide: turn.hide,
      selfAnswered: (check) =>
        asks &&
        check.kind === 'mcp' &&
        check.server === askServer &&
        check.tool === askTool,
    });
  const forgetSecrets =
    session &&
    turn.secretTools &&
    noteDaemonSecretApprovals(
      {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      {
        session: {
          check: (check, display) =>
            session.check(check, {
              ...display,
              onAwaitingUser: () => {
                display.onAwaitingUser?.();
                turn.awaitingUser();
              },
            }),
        },
        mode,
        agentName: agent.name,
      },
    );
  const botRefusal = bindClaudeBotTools(
    scope,
    options.checkBotTool,
    running,
    () => true,
    () => (asks ? `mcp__${askServer}__${askTool}` : undefined),
    ordinaryTurnStarter(options, scope, launch.prompt.messageId),
    options.agentCustody,
    () => turn.bot?.held,
    () => turn.limit,
  );
  return {
    check: (check, display) =>
      session?.check(check, {
        ...display,
        onAwaitingUser: turn.awaitingUser,
      }) ??
      Promise.resolve({
        decision: 'deny',
        message: DAEMON_CHAT_TURN_APPROVAL_CHECK_FAILED,
      }),
    setMode: () => void session?.reevaluatePendingApprovals(),
    reevaluatePendingApprovals: () =>
      session?.reevaluatePendingApprovals() ?? Promise.resolve(),
    invalidatePending: () => session?.invalidatePending(),
    botModeToolRefusal: (tool, toolInput) =>
      botRefusal(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
          chatTurn: true,
          cwd,
        },
        tool,
        toolInput,
      ),
    dispose: () => {
      if (forgetSecrets) forgetSecrets();
      session?.dispose();
    },
  };
}

export function unservedSessionTurnPart(
  params: WorkerAgentTurnRunParams,
  provider: SessionTurnAgent['provider'],
): string | null {
  const { launch, providerId, model } = params;
  if (!launch) return 'launch';
  if (
    providerId !== provider ||
    (launch.executionHarness !== null && launch.executionHarness !== provider)
  )
    return 'harness';
  if (!model) return 'model';
  if (
    launch.session.fork !== null ||
    launch.session.reconstructionSeedId !== null
  )
    return 'session';
  if (launch.mode.codexProposalMode !== null) return 'plan_mode';
  if (launch.delegation !== null) return 'delegation';
  if (launch.prompt.blocks.some(({ type }) => type !== 'text'))
    return 'attachment';
  return null;
}

type Outcome = Awaited<ReturnType<DaemonAgentTurnHarness['run']>>;

export function sessionTurnHarness(options: {
  readonly refusal: (params: WorkerAgentTurnRunParams) => string | null;
  readonly busy: string;
  readonly teardownWaitMs: number;
  readonly runTurn: (
    input: RunInput,
    launch: Launch,
    tearingDown: (work: Promise<void>) => void,
  ) => Promise<Outcome>;
}): DaemonAgentTurnHarness {
  const ending = new Map<string, Promise<void>>();
  return {
    refusal: options.refusal,
    close: async () => {
      await Promise.all([...ending.values()]);
    },
    async run(input) {
      const { params, signal } = input;
      const { launch } = params;
      if (
        !launch ||
        options.refusal(params) !== null ||
        input.session.providerSessionId !== launch.session.providerSessionId
      )
        return 'failed';
      const key = JSON.stringify(params.scope);
      const previous = ending.get(key);
      let teardown: Promise<void> | undefined;
      const run = (async (): Promise<Outcome> => {
        if (
          previous &&
          !(await settledWithin(previous, signal, options.teardownWaitMs))
        ) {
          if (signal.aborted) return 'failed';
          throw new DaemonAgentTurnRefusedError(options.busy);
        }
        return options.runTurn(input, launch, (work) => {
          teardown = work;
        });
      })();
      const settled = (async (): Promise<void> => {
        await Promise.allSettled([previous, run]);
        await teardown;
      })();
      ending.set(key, settled);
      void settled.then(() => {
        if (ending.get(key) === settled) ending.delete(key);
      });
      return run;
    },
  };
}
