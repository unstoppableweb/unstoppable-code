import { turnRtkEnabled } from './agent-claude-turn-admission';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate as nextLoopTurn } from 'node:timers/promises';
import {
  configureOpenCodeHostPort,
  configureOpenCodeRuntime,
  hasOpenCodeHostPort,
  hasOpenCodeRuntime,
} from '@canopy/core-runtime/node/agent/providers/opencode';
import {
  buildSessionKey,
  type AgentSession,
  type AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { AgentInterfacePort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { createOpenCodeProviderRuntime } from '@canopy/desktop-shared/node/agent/providers/opencode/runtime';
import { OpenCodeProvider } from '@canopy/desktop-shared/node/agent/providers/opencode/opencode-session';
import { unregisterSession } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentTurnHarness,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { parseCanopyProxyError } from '@canopy/protocol/llm-gateway';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { inheritedFolderPlugins } from './agent-cursor-turn-facts';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import { narrow } from './agent-claude-host-ports';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import {
  daemonPromptSuggestionsWanted,
  offerDaemonPromptSuggestion,
} from './agent-claude-suggestions';
import { daemonAgentSessionRuntime } from './agent-claude-turn-harness';
import {
  createDaemonOpenCodeHostPort,
  type DaemonOpenCodeHost,
  type DaemonOpenCodeHostTurn,
  type DaemonOpenCodeStandaloneHome,
} from './agent-opencode-host-ports';
import {
  keepSessionInstructions,
  sessionPluginSelections,
} from './agent-session-host-parts';
import type { OpenCodePlan } from './agent-opencode-plan-proposals';
import { openCodeTurnRefusal } from './agent-opencode-turn-entry';
import {
  endPayload,
  fits,
  NO_APP_ADVISOR_RUNTIME,
  offeredTools,
  openSessionTurnApprovals,
  openSessionTurnRoutes,
  promptText,
  REFUSED_TEXT_MAX,
  sessionTurnBotOf,
  sessionTurnHarness,
  type SessionTurnAgent,
  type SessionTurnOptions,
} from './agent-session-turn-parts';
import {
  DAEMON_PLAN_UNHIDDEN,
  daemonSecretHiding,
  hiddenTurnReason,
  hideInTurnEvents,
  offersAcpSecretTools,
  type DaemonSecretHiding,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  noteDaemonSecretStop,
  runsWithoutSecrets,
} from './agent-secret-turn-tools';
import { installDaemonAgentSessionHost } from './agent-session-host';
import { createDaemonClaudeTurnMode } from './agent-turn-approval-mode';
import { endsTurn } from './agent-turn-text-masking';
import {
  createGatedTurnMcp,
  type TurnMcpServers,
} from './agent-host-in-process';
import { ordinaryTurnStarter } from './agent-claude-bot-tools';
import type { DaemonTurnToolChat } from './canopy-turn-tools';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
} from './project-turn-tools';

export { OpenCodeProvider };

export const DAEMON_OPENCODE_CHAT_BUSY =
  'The last OpenCode turn in this chat is still ending. Send your message again.';

export const DAEMON_OPENCODE_CAPABILITIES_MESSAGE =
  "This chat's skills and plugins weren't ready, so your message wasn't sent. Send it again.";

export const DAEMON_OPENCODE_CHAT_FOLDER_MESSAGE =
  "This chat's Cowork project couldn't be found, so its OpenCode session can't be opened and your message wasn't sent. Try again.";

export const DAEMON_OPENCODE_ABANDONED_MESSAGE =
  'OpenCode was disconnected before it started, so your message was not sent.';

export const DAEMON_OPENCODE_BOTS_UNSERVED_MESSAGE =
  "This Bot's tools aren't available in this background service, so your message wasn't sent.";

export const DAEMON_OPENCODE_TEARDOWN_WAIT_MS = 20_000;

const OPENCODE: SessionTurnAgent = {
  provider: 'opencode',
  name: 'OpenCode',
  surface: 'opencode-acp',
  coworkSurface: 'opencode-acp-standalone',
};

export interface DaemonOpenCodeTurnOptions
  extends DaemonOpenCodeHost, SessionTurnOptions {
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly toolKeys: (
    chat: DaemonTurnToolChat,
  ) => Promise<Iterable<CanopyToolKey>>;
  readonly isCowork: (workspaceId: string) => Promise<boolean>;
  readonly standaloneHome?: (
    worktreeId: string,
  ) => Promise<DaemonOpenCodeStandaloneHome | undefined>;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly capabilities: (turnRunId: string) => OpenCodeTurnSources | undefined;
  readonly attachments?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<
    { readonly baseDir: string; readonly paths: readonly string[] } | undefined
  >;
  readonly startedByPerson?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly mcpServers?: (turnRunId: string) => TurnMcpServers | undefined;
  readonly mcpLauncher?: Parameters<typeof createGatedTurnMcp>[1];
  readonly storedMode?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly proposePlan?: (plan: OpenCodePlan) => Promise<void>;
  readonly secrets?: DaemonTurnSecrets;
  readonly teardownWaitMs?: number;
}

type RunInput = Parameters<DaemonAgentTurnHarness['run']>[0];
type Outcome = Awaited<ReturnType<DaemonAgentTurnHarness['run']>>;
type Launch = NonNullable<WorkerAgentTurnRunParams['launch']>;

let turns: AsyncLocalStorage<DaemonOpenCodeHostTurn> | undefined;

function installOnce(): AsyncLocalStorage<DaemonOpenCodeHostTurn> {
  if (turns) return turns;
  if (hasOpenCodeHostPort() || hasOpenCodeRuntime())
    throw new Error('Another host already runs OpenCode in this process.');
  const store = new AsyncLocalStorage<DaemonOpenCodeHostTurn>();
  installDaemonAgentSessionHost(
    {
      readPreferences: () => {
        const turn = store.getStore();
        return turn && Promise.resolve(turn.preferences);
      },
    },
    daemonAgentSessionRuntime,
  );
  configureOpenCodeHostPort(
    createDaemonOpenCodeHostPort(() => store.getStore()),
  );
  configureOpenCodeRuntime(createOpenCodeProviderRuntime());
  turns = store;
  return store;
}

function refusedText(
  data: Record<string, unknown>,
  hide: DaemonSecretHiding,
): string {
  const text = typeof data.error === 'string' ? data.error.trim() : '';
  const shown = parseCanopyProxyError(text)?.message ?? text;
  return (
    shown ? hiddenTurnReason(hide, shown) : "OpenCode couldn't start this turn."
  ).slice(0, REFUSED_TEXT_MAX);
}

const noSteering = (
  attemptId: string,
): {
  kind: 'rejected';
  attemptId: string;
  reason: string;
} => ({
  kind: 'rejected',
  attemptId,
  reason: "OpenCode can't take a message while it is working.",
});

export function createDaemonOpenCodeTurnHarness(
  options: DaemonOpenCodeTurnOptions,
): DaemonAgentTurnHarness {
  const standaloneHomeOf = async ({
    workspaceId,
    worktreeId,
  }: WorkerAgentTurnScope): Promise<
    DaemonOpenCodeStandaloneHome | undefined
  > => {
    if (workspaceId !== STANDALONE_CHAT_PROJECT_ID) return undefined;
    try {
      return await options.standaloneHome?.(worktreeId);
    } catch (error) {
      options.log?.('A standalone chat has no readable Cowork project.', error);
      throw new DaemonAgentTurnRefusedError(
        DAEMON_OPENCODE_CHAT_FOLDER_MESSAGE,
      );
    }
  };

  const runTurn = async (
    input: RunInput,
    launch: Launch,
    tearingDown: (work: Promise<void>) => void,
  ): Promise<Outcome> => {
    const { params, signal } = input;
    const { scope, turnRunId, model } = params;
    const { messageId } = launch.prompt;
    if (!model) return 'failed';
    const cwd = await verifiedCwd(
      await options.resolveCwd(scope, launch.cwdRootId),
    );
    const read = await options.readPreferences();
    if (!cwd || !read || signal.aborted) return 'failed';
    const capabilities = options.capabilities(turnRunId);
    if (!capabilities)
      throw new DaemonAgentTurnRefusedError(
        DAEMON_OPENCODE_CAPABILITIES_MESSAGE,
      );
    const bot = sessionTurnBotOf(
      options,
      scope,
      messageId,
      DAEMON_OPENCODE_BOTS_UNSERVED_MESSAGE,
    );
    const inherited = bot
      ? []
      : await inheritedFolderPlugins(
          options.dataDir,
          options.homeEnvironment ?? process.env,
          cwd,
          capabilities,
          read,
        );
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const hide = daemonSecretHiding(options.secrets, chat, cwd);
    if (typeof inherited === 'string')
      throw new DaemonAgentTurnRefusedError(hiddenTurnReason(hide, inherited));
    const planMode = launch.mode.planMode === true;
    const mode = createDaemonClaudeTurnMode({
      readStored: () => Promise.resolve(options.storedMode?.(scope)),
      admitted: launch.approval.mode,
      restricted: planMode || isDaemonScopedRun(turnRunId),
    });
    const loadsMoreTools =
      options.toolReloads !== undefined &&
      !bot &&
      isDaemonWorktreeScope(scope) &&
      launch.capabilities.deferredToolsAllowed === true;
    const [cowork, standaloneHome, attachments, keys] = await Promise.all([
      bot ? false : options.isCowork(scope.workspaceId),
      standaloneHomeOf(scope),
      input.continues ? undefined : options.attachments?.(scope, messageId),
      options.toolKeys({
        provider: 'opencode',
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        cwdRootId: launch.cwdRootId,
        ...(loadsMoreTools && { loadsMoreTools: true }),
      }),
      mode.start(),
    ]);
    const direct =
      !bot && !cowork && options.startedByPerson
        ? await options.startedByPerson(scope, messageId)
        : undefined;
    if (signal.aborted) return 'failed';
    const suggestions =
      direct === undefined
        ? daemonPromptSuggestionsWanted(turnRunId)
        : direct && read.promptSuggestionsEnabled !== false;
    const hideInEvents = hideInTurnEvents(options.secrets, chat, cwd);
    const store = installOnce();
    const ended = new AbortController();
    const running = AbortSignal.any([signal, ended.signal]);
    const secretTools =
      options.approvals !== undefined &&
      !runsWithoutSecrets(turnRunId) &&
      offersAcpSecretTools(options.secrets, chat, model);
    const offered = offeredTools(
      cowork ? OPENCODE.coworkSurface : OPENCODE.surface,
      options.approvals !== undefined,
      secretTools,
    );
    const served = new Set([...keys].filter((key) => offered.has(key)));
    if (input.waits) served.add('ask_user_question');
    const limit = projectTurnGate(
      options.checkProjectTool,
      ordinaryTurnStarter(options, scope, messageId),
      scope,
      messageId,
      () => mode.current(),
    );
    const routes = openSessionTurnRoutes(OPENCODE, options, {
      mode: () => mode.current(),
      input,
      launch,
      cwd,
      cowork,
      running,
      ...(bot && { bot }),
      hide,
      secretTools,
      loadsMoreTools,
      ...(limit && { limit }),
    });

    const servers = options.mcpServers?.(turnRunId);
    const mcp = servers && createGatedTurnMcp(servers, options.mcpLauncher);
    const turn: DaemonOpenCodeHostTurn = {
      host: options,
      scope,
      cowork,
      ...(standaloneHome && { standaloneHome }),
      runtimeOpened: ({ abandoned }) => {
        if (abandoned?.aborted) abandon();
        else abandoned?.addEventListener('abort', abandon, { once: true });
      },
      preferences: { ...read, promptSuggestionsEnabled: suggestions },
      served,
      route: routes.route,
      capabilities,
      inherited,
      ...(mcp && { mcp }),
      openApprovals: (given) =>
        openSessionTurnApprovals(
          OPENCODE,
          options,
          {
            input,
            launch,
            cwd,
            running,
            mode: () => mode.current(),
            awaitingUser: routes.awaitingUser,
            ...(bot && { bot }),
            hide,
            secretTools,
            ...(limit && { limit }),
          },
          given,
        ),
      proposePlan: async ({ plan: proposed, isCurrent }) => {
        if (cowork || !options.proposePlan) return;
        const plan = hide(proposed)?.value;
        if (typeof plan !== 'string') throw new Error(DAEMON_PLAN_UNHIDDEN);
        await options.proposePlan({
          scope,
          turnRunId,
          plan,
          isCurrent: () => !running.aborted && isCurrent(),
        });
      },
    };
    const interfacePort = narrow<AgentInterfacePort>('openCodeInterfacePort', {
      publishPromptSuggestion: (target, data) => {
        if (
          suggestions &&
          target.projectId === chat.projectId &&
          target.worktreeId === chat.worktreeId &&
          target.chatId === chat.chatId &&
          data.turnUserMessageId === messageId
        )
          offerDaemonPromptSuggestion(
            {
              ...chat,
              turnUserMessageId: messageId,
              text: data.text,
            },
            hide,
          );
      },
    });
    const { thinkingLevel } = launch.model;
    const { instructions } = launch;
    const sessionOptions: AgentSessionOptions = {
      ...chat,
      cwd,
      providerType: 'opencode',
      executionHarness: 'opencode',
      ...(bot
        ? {
            assistantMode: 'app-advisor' as const,
            appAdvisorRuntime: NO_APP_ADVISOR_RUNTIME,
          }
        : { assistantMode: 'default' as const }),
      model,
      selectedModel: model,
      planMode,
      approvalMode: mode.current(),
      ...(isThinkingLevel(thinkingLevel) && { thinkingLevel }),
      ...(launch.session.providerSessionId !== null && {
        sdkSessionId: launch.session.providerSessionId,
      }),
      ...(launch.executionContext !== null && {
        executionContext: launch.executionContext,
      }),
      ...(instructions.systemPromptAppend !== null && {
        systemPromptAppend: instructions.systemPromptAppend,
      }),
      ...(instructions.globalInstructionsBlock !== null && {
        globalInstructionsBlock: instructions.globalInstructionsBlock,
      }),
      ...(instructions.globalInstructionsSnapshot !== null && {
        globalInstructionsSnapshot: instructions.globalInstructionsSnapshot,
      }),
      pluginSelections: sessionPluginSelections(turn),
      applyGlobalPluginDefaults: false,
      deferredToolsAllowed:
        launch.capabilities.deferredToolsAllowed === true &&
        (bot !== undefined || served.has('load_deferred_tools')),
      codeGraphToolsAdvertised: served.has('query_code_graph'),
      rtkEnabled: turnRtkEnabled(launch, read),
      interfaceTools: [],
    };

    let taken = false;
    let keeping: Promise<void> | undefined;
    let end: Record<string, unknown> | undefined;
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const early: Record<string, unknown>[] = [];
    const deliver = (events: readonly Record<string, unknown>[]): void => {
      for (const data of events) {
        const terminal = endsTurn(data);
        if (terminal || fits(data))
          input.emit({
            kind: 'transcript',
            terminal,
            payload: terminal ? endPayload(data) : data,
          });
      }
    };
    let abandonedRun = false;
    const abandon = (): void => {
      if (end || abandonedRun) return;
      abandonedRun = true;
      if (taken) deliver(hideInEvents.rest());
      ended.abort();
      routes.close();
      void mcp?.close().catch(() => undefined);
      finish();
    };
    const onEvent = (data: unknown): void => {
      if (end || abandonedRun || !isRecord(data)) return;
      if (endsTurn(data)) end = data;
      if (!taken && data.type === 'system' && data.subtype === 'init') {
        taken = true;
        input.accepted();
        keeping = keepSessionInstructions(
          options.getRepository(),
          scope,
          turnRunId,
          instructions.globalInstructionsBlock,
        ).catch((error: unknown) =>
          options.log?.('The chat instructions could not be saved.', error),
        );
        for (const event of early.splice(0)) deliver(hideInEvents.next(event));
      }
      if (taken) deliver(hideInEvents.next(data));
      else if (!end) early.push(data);
      if (end) finish();
    };

    const key = buildSessionKey(chat.projectId, chat.worktreeId, chat.chatId);
    let session: AgentSession | undefined;
    const stop = (): void => {
      void session?.cancel().catch(() => undefined);
    };
    const forgetStop = secretTools
      ? noteDaemonSecretStop(chat, stop)
      : undefined;
    try {
      return await store.run(turn, () =>
        runInAgentWorker({ kind: 'turn', runId: turnRunId }, async () => {
          const opened = new OpenCodeProvider().createSession(
            sessionOptions,
            onEvent,
            interfacePort,
          );
          session = opened;
          input.bindSteering?.({
            setApprovalMode: async (requested) => {
              if (running.aborted) throw new Error('No live turn.');
              await mode.change(requested);
              await opened.setApprovalMode(mode.current());
            },
            target: () => undefined,
            steer: ({ attemptId }) => Promise.resolve(noSteering(attemptId)),
          });
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) return 'failed';
          opened.sendMessage(promptText(launch), {
            userMessageId: messageId,
            userInitiatedTurn: direct ?? true,
            ...(attachments && { attachments }),
          });
          await finished;
          const lateSuggestion = nextLoopTurn();
          await Promise.all([keeping, lateSuggestion]);
          if (!end) {
            if (!taken && !signal.aborted)
              throw new DaemonAgentTurnRefusedError(
                DAEMON_OPENCODE_ABANDONED_MESSAGE,
              );
            return 'failed';
          }
          if (end.type === 'error') {
            if (!taken && !signal.aborted)
              throw new DaemonAgentTurnRefusedError(refusedText(end, hide));
            return 'failed';
          }
          return end.subtype === 'cancelled' ? 'cancelled' : 'completed';
        }),
      );
    } finally {
      signal.removeEventListener('abort', stop);
      forgetStop?.();
      const over = session;
      const teardown = (async (): Promise<void> => {
        try {
          await over?.destroy();
          if (over) unregisterSession(key, over);
        } finally {
          await mcp?.close();
        }
      })();
      tearingDown(teardown.catch(() => undefined));
      if (!abandonedRun) await teardown;
      ended.abort();
      routes.close();
    }
  };

  return sessionTurnHarness({
    refusal: openCodeTurnRefusal,
    busy: DAEMON_OPENCODE_CHAT_BUSY,
    teardownWaitMs: options.teardownWaitMs ?? DAEMON_OPENCODE_TEARDOWN_WAIT_MS,
    runTurn,
  });
}
