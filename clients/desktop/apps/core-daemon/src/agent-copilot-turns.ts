import { AsyncLocalStorage } from 'node:async_hooks';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  configureCopilotHostPort,
  configureCopilotRuntime,
  hasCopilotHostPort,
  hasCopilotRuntime,
} from '@canopy/core-runtime/node/agent/providers/copilot';
import {
  buildSessionKey,
  type AgentSession,
  type AgentSessionHostInterfacePort,
  type AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { CopilotProvider } from '@canopy/desktop-shared/node/agent/providers/copilot/copilot-session';
import { createCopilotProviderRuntime } from '@canopy/desktop-shared/node/agent/providers/copilot/runtime';
import { unregisterSession } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import type { TurnContinuations } from '@canopy/execution-engine/node/agent-host/daemon-host/continuing-turn';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentTurnHarness,
  questionAnswers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import { narrow } from './agent-claude-host-ports';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { turnRtkEnabled } from './agent-claude-turn-admission';
import { daemonAgentSessionRuntime } from './agent-claude-turn-harness';
import {
  createDaemonCopilotHostPort,
  type DaemonCopilotHost,
  type DaemonCopilotHostTurn,
} from './agent-copilot-host-ports';
import { copilotTurnRefusal } from './agent-copilot-turn-entry';
import type { DaemonCopilotTurnSource } from './agent-copilot-turn-source';
import { ordinaryTurnStarter } from './agent-claude-bot-tools';
import { daemonTurnPrompt } from './chat-turn-prompt-facts';
import { startsAsTyped } from './chat-turn-starter';
import { inheritedFolderPlugins } from './agent-cursor-turn-facts';
import {
  createGatedTurnMcp,
  type TurnMcpServers,
} from './agent-host-in-process';
import type { DaemonOpenCodeStandaloneHome } from './agent-opencode-host-ports';
import {
  daemonSecretHiding,
  hiddenTurnReason,
  hideInTurnEvents,
  offersAcpSecretTools,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  noteDaemonSecretStop,
  runsWithoutSecrets,
} from './agent-secret-turn-tools';
import { installDaemonAgentSessionHost } from './agent-session-host';
import {
  keepSessionInstructions,
  sessionPluginSelections,
} from './agent-session-host-parts';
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
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import { createDaemonClaudeTurnMode } from './agent-turn-approval-mode';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import {
  withProjectEnvironment,
  type DaemonTurnEnvironmentReader,
} from './agent-turn-environment';
import { endsTurn } from './agent-turn-text-masking';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';
import { isCoworkTurnChat, type DaemonTurnToolChat } from './canopy-turn-tools';
import {
  projectTurnGate,
  type DaemonProjectToolCheck,
} from './project-turn-tools';

export const DAEMON_COPILOT_CHAT_BUSY =
  'The last Copilot turn in this chat is still ending. Send your message again.';

export const DAEMON_COPILOT_CAPABILITIES_MESSAGE =
  "This chat's skills and plugins weren't ready, so your message wasn't sent. Send it again.";

export const DAEMON_COPILOT_CHAT_FOLDER_MESSAGE =
  "This chat's Cowork project couldn't be found, so its Copilot session can't be opened and your message wasn't sent. Try again.";

export const DAEMON_COPILOT_BOTS_UNSERVED_MESSAGE =
  "This Bot's tools aren't available in this background service, so your message wasn't sent.";

export const DAEMON_COPILOT_NO_ANSWERS =
  'Nobody can answer a question in this turn.';

const TEARDOWN_WAIT_MS = 20_000;

const COPILOT: SessionTurnAgent = {
  provider: 'copilot',
  name: 'Copilot',
  surface: 'copilot-sdk',
  coworkSurface: 'copilot-sdk-standalone',
};

export interface DaemonCopilotTurnOptions
  extends DaemonCopilotHost, SessionTurnOptions {
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  readonly source: Pick<DaemonCopilotTurnSource, 'connection'>;
  readonly turnEnvironment: DaemonTurnEnvironmentReader;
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
  readonly mcpServers?: (turnRunId: string) => TurnMcpServers | undefined;
  readonly mcpLauncher?: Parameters<typeof createGatedTurnMcp>[1];
  readonly storedMode?: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly secrets?: DaemonTurnSecrets;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly continuations?: Pick<TurnContinuations, 'resultTaken'>;
  readonly toolReloads?: Pick<DaemonChatToolReloads, 'acknowledge'>;
  readonly teardownWaitMs?: number;
}

type RunInput = Parameters<DaemonAgentTurnHarness['run']>[0];
type Outcome = Awaited<ReturnType<DaemonAgentTurnHarness['run']>>;
type Launch = NonNullable<WorkerAgentTurnRunParams['launch']>;

let turns: AsyncLocalStorage<DaemonCopilotHostTurn> | undefined;

function installOnce(): AsyncLocalStorage<DaemonCopilotHostTurn> {
  if (turns) return turns;
  if (hasCopilotHostPort() || hasCopilotRuntime())
    throw new Error('Another host already runs Copilot in this process.');
  const store = new AsyncLocalStorage<DaemonCopilotHostTurn>();
  installDaemonAgentSessionHost(
    {
      readPreferences: () => {
        const turn = store.getStore();
        return turn && Promise.resolve(turn.preferences);
      },
    },
    daemonAgentSessionRuntime,
  );
  configureCopilotHostPort(createDaemonCopilotHostPort(() => store.getStore()));
  configureCopilotRuntime(createCopilotProviderRuntime());
  turns = store;
  return store;
}

const definedOnly = (
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );

export function createDaemonCopilotTurnHarness(
  options: DaemonCopilotTurnOptions,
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
      throw new DaemonAgentTurnRefusedError(DAEMON_COPILOT_CHAT_FOLDER_MESSAGE);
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
        DAEMON_COPILOT_CAPABILITIES_MESSAGE,
      );
    const bot = sessionTurnBotOf(
      options,
      scope,
      messageId,
      DAEMON_COPILOT_BOTS_UNSERVED_MESSAGE,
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
    const starter = bot
      ? undefined
      : ordinaryTurnStarter(options, scope, messageId);
    const limit = projectTurnGate(
      options.checkProjectTool,
      starter,
      scope,
      messageId,
      () => mode.current(),
    );
    const mayUseSecrets = async (): Promise<boolean> => {
      if (!starter) return true;
      const by = await starter().catch((): 'unknown' => 'unknown');
      const cowork = isCoworkTurnChat({ ...chat, cwdRootId: launch.cwdRootId });
      return startsAsTyped(by) || (!cowork && by !== 'unknown');
    };
    const [cowork, standaloneHome, project, keys, secretsAllowed] =
      await Promise.all([
        bot ? false : options.isCowork(scope.workspaceId),
        standaloneHomeOf(scope),
        options.turnEnvironment(params, signal, { includeGitHubToken: false }),
        options.toolKeys({
          provider: 'copilot',
          projectId: chat.projectId,
          worktreeId: chat.worktreeId,
          cwdRootId: launch.cwdRootId,
          ...(loadsMoreTools && { loadsMoreTools: true }),
        }),
        mayUseSecrets(),
        mode.start(),
      ]);
    if (signal.aborted) return 'failed';
    const hideInEvents = hideInTurnEvents(options.secrets, chat, cwd);
    const store = installOnce();
    const ended = new AbortController();
    const running = AbortSignal.any([signal, ended.signal]);
    const secretTools =
      options.approvals !== undefined &&
      secretsAllowed &&
      !runsWithoutSecrets(turnRunId) &&
      !daemonTurnPrompt(turnRunId)?.fromDevice &&
      offersAcpSecretTools(options.secrets, chat, model, 'copilot');
    const offered = offeredTools(
      cowork ? COPILOT.coworkSurface : COPILOT.surface,
      options.approvals !== undefined,
      secretTools,
    );
    const served = new Set([...keys].filter((key) => offered.has(key)));
    if (input.waits) served.add('ask_user_question');
    const routes = openSessionTurnRoutes(COPILOT, options, {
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
    const connection = options.source.connection();
    const answers =
      input.waits &&
      questionAnswers(input.waits, (asked) => hide(asked, { mayBeCut: true }));
    const turn: DaemonCopilotHostTurn = {
      host: options,
      scope,
      cwd,
      cowork,
      ...(standaloneHome && { standaloneHome }),
      preferences: read,
      served,
      route: routes.route,
      capabilities,
      inherited,
      ...(mcp && { mcp }),
      connection,
      environment: definedOnly(
        withProjectEnvironment(
          options.environment,
          project.variables,
          options.os === 'win32',
        ),
      ),
      resultTaken: (toolUseId) =>
        bot
          ? options.continuations?.resultTaken?.(scope, toolUseId) === true
          : options.toolReloads?.acknowledge(scope, toolUseId) === true,
      promptAccepted: () => {
        promptTaken = true;
        nameSession();
      },
      askPerson: async (_port, { questions, toolUseId, ...asked }) => {
        if (!answers) throw new Error(DAEMON_COPILOT_NO_ANSWERS);
        asked.onAwaitingUser?.();
        return answers(questions, {
          ...(toolUseId !== undefined && { toolUseId }),
          signal: asked.signal
            ? AbortSignal.any([running, asked.signal])
            : running,
        });
      },
      openApprovals: (given) =>
        openSessionTurnApprovals(
          COPILOT,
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
    };
    const interfacePort = narrow<AgentSessionHostInterfacePort>(
      'copilotInterfacePort',
      {},
    );
    const { thinkingLevel } = launch.model;
    const { instructions } = launch;
    const sessionOptions: AgentSessionOptions = {
      ...chat,
      cwd,
      providerType: 'copilot',
      executionHarness: 'copilot',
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
    let promptTaken = false;
    let naming: Record<string, unknown> | undefined;
    let keeping: Promise<void> | undefined;
    let end: Record<string, unknown> | undefined;
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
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
    const nameSession = (): void => {
      const data = naming;
      if (!data || end) return;
      naming = undefined;
      keeping ??= keepSessionInstructions(
        options.getRepository(),
        scope,
        turnRunId,
        instructions.globalInstructionsBlock,
      ).catch((error: unknown) =>
        options.log?.('The chat instructions could not be saved.', error),
      );
      deliver(hideInEvents.next(data));
    };
    const onEvent = (data: unknown): void => {
      if (end || !isRecord(data)) return;
      const ends = endsTurn(data);
      if (!taken && !ends) {
        taken = true;
        input.accepted();
      }
      if (data.type === 'system' && data.subtype === 'init') {
        naming = data;
        if (promptTaken) nameSession();
        return;
      }
      if (ends) end = data;
      else nameSession();
      if (taken) deliver(hideInEvents.next(data));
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
          const opened = new CopilotProvider().createSession(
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
            steer: ({ attemptId }) => {
              const refusal = chatInputRefusal('steering-unavailable');
              return Promise.resolve({
                kind: 'rejected',
                attemptId,
                reason: refusal.summary,
                refusal,
              });
            },
          });
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) return 'failed';
          opened.sendMessage(promptText(launch), { userMessageId: messageId });
          await finished;
          await keeping;
          if (end?.type === 'error') {
            if (!taken && !signal.aborted)
              throw new DaemonAgentTurnRefusedError(
                hiddenTurnReason(
                  hide,
                  typeof end.error === 'string' && end.error.trim() !== ''
                    ? end.error
                    : 'Copilot chat failed.',
                ).slice(0, REFUSED_TEXT_MAX),
              );
            return 'failed';
          }
          return end?.subtype === 'cancelled' ? 'cancelled' : 'completed';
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
          connection.close();
          await mcp?.close();
        }
      })();
      tearingDown(teardown.catch(() => undefined));
      await teardown;
      ended.abort();
      routes.close();
    }
  };

  return sessionTurnHarness({
    refusal: copilotTurnRefusal,
    busy: DAEMON_COPILOT_CHAT_BUSY,
    teardownWaitMs: options.teardownWaitMs ?? TEARDOWN_WAIT_MS,
    runTurn,
  });
}
