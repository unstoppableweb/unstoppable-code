import { realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getAntigravityWorkerRuntime } from '@canopy/core-runtime/node/agent/providers/antigravity';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type {
  AgentSession,
  AgentSessionHostInterfacePort,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { cursorCanopyMcpServerNames } from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import {
  buildSessionKey,
  unregisterSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import type { openAntigravityRuntime } from '@canopy/desktop-shared/node/antigravity/runtime';
import { runInAgentWorker } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { isAntigravityModel } from '@canopy/protocol/models';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentHarnessOutcome,
  type DaemonAgentTurnHarness,
  questionAnswers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { DaemonAntigravityChats } from './agent-antigravity-chats';
import {
  openDaemonAntigravityTools,
  runWithDaemonAntigravityHost,
  type DaemonAntigravityHostTurn,
} from './agent-antigravity-host';
import {
  bindClaudeBotTools,
  ordinaryTurnStarter,
} from './agent-claude-bot-tools';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { projectTurnGate } from './project-turn-tools';
import { narrow } from './agent-claude-host-ports';
import {
  daemonPromptSuggestionsWanted,
  offerDaemonPromptSuggestion,
} from './agent-claude-suggestions';
import { createDaemonChatTurnApprovalSession } from './agent-claude-turn-approvals';
import {
  daemonClaudeHarnessShared,
  type DaemonClaudeTurnHarnessOptions,
} from './agent-claude-turn-harness';
import {
  DAEMON_PLAN_UNHIDDEN,
  daemonSecretHiding,
  hiddenTurnReason,
  hideInTurnEvents,
} from './agent-secret-turn-guard';
import type { DaemonTurnGatewayRequirement } from './agent-gateway-requirement';
import {
  createGatedTurnMcp,
  type TurnMcpServers,
} from './agent-host-in-process';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';
import { daemonTurnApprovalPolicy } from './agent-turn-approval-policy';
import { endsTurn, type TurnEvent } from './agent-turn-text-masking';
import { createDaemonAppToolGrants } from './canopy-turn-interface-tools';
import { STOPPED_TURN_CONTINUATION_PROMPT } from './chat-turn-launch-builder';
import { daemonTurnPrompt } from './chat-turn-prompt-facts';

export const DAEMON_ANTIGRAVITY_TURN_REFUSED =
  'Google chats run in the background only in a project or a task, with a Google subscription model.';

export const DAEMON_ANTIGRAVITY_GATEWAY_REQUIRED =
  "This work must use a model gateway, and Google chats can't use one. Choose another model, then send your message again.";

export const DAEMON_ANTIGRAVITY_GATEWAY_UNREAD =
  "The model gateway setting couldn't be read, so your message wasn't sent. Send it again.";

export const DAEMON_ANTIGRAVITY_CAPABILITIES_LOST =
  "This chat's skills and plugins weren't ready, so your message wasn't sent. Send it again.";

export const DAEMON_ANTIGRAVITY_ATTACHMENTS_LOST =
  "The files attached to this message couldn't be read, so it wasn't sent. Send it again.";

export const DAEMON_ANTIGRAVITY_CHAT_BUSY =
  "This chat's previous Google turn hasn't ended yet, so your message wasn't sent. Send it again in a moment.";

export const DAEMON_ANTIGRAVITY_DATA_FOLDER =
  "Google chats can't run in this background service, because it uses another data folder.";

const APPROVAL_PROMPT_MS = 240_000;
const TEARDOWN_WAIT_MS = 20_000;
const SUGGESTION_WAIT_MS = 1_000;
const REFUSAL_TEXT_MAX = 1_024;

export interface DaemonAntigravityTurnInputs {
  readonly chats: DaemonAntigravityChats;
  readonly folders: (turnRunId: string) => OpenCodeTurnSources | undefined;
  readonly proposePlan: (proposal: {
    readonly scope: WorkerAgentTurnScope;
    readonly turnRunId: string;
    readonly plan: string;
    readonly source: 'antigravity';
  }) => Promise<void>;
  readonly gatewayRequired: DaemonTurnGatewayRequirement;
  readonly onError?: (error: unknown, context: string) => void;
  readonly toolReloads?: Pick<DaemonChatToolReloads, 'acknowledge'>;
  readonly openRuntime?: typeof openAntigravityRuntime;
  readonly mcpServers?: (turnRunId: string) => TurnMcpServers | undefined;
  readonly mcpLauncher?: Parameters<typeof createGatedTurnMcp>[1];
}

const { field, fits, promptText, turnMode, untilAborted } =
  daemonClaudeHarnessShared;

type Refusal =
  | 'harness'
  | 'model'
  | 'surface'
  | 'billing'
  | 'session'
  | 'prompt';

export function hostedAntigravityTurnRefusal(
  params: WorkerAgentTurnRunParams,
): Refusal | null {
  const { launch, model, scope } = params;
  if (
    !launch ||
    params.providerId !== 'antigravity' ||
    launch.executionHarness !== 'antigravity' ||
    launch.claude !== undefined ||
    launch.codex !== null
  )
    return 'harness';
  if (model === null || !isAntigravityModel(model)) return 'model';
  if (launch.surface !== 'worktree' || isBotProjectId(scope.workspaceId))
    return 'surface';
  const { billing, session, routing } = launch;
  if (
    billing.routes.length !== 0 ||
    billing.accountProxy === 'proxy' ||
    billing.requiredAccountProxyConnectionId !== null ||
    (routing !== undefined && routing.route !== 'native_subscription')
  )
    return 'billing';
  if (session.fork !== null || session.reconstructionSeedId !== null)
    return 'session';
  return launch.prompt.blocks.every(({ type }) => type === 'text')
    ? null
    : 'prompt';
}

const holdsDataDir = (dataDir: string): boolean => {
  try {
    return (
      realpathSync.native(getCanopyDataDir()) === realpathSync.native(dataDir)
    );
  } catch {
    return false;
  }
};

const refuse = (message: string): never => {
  throw new DaemonAgentTurnRefusedError(message.slice(0, REFUSAL_TEXT_MAX));
};

const RECOVERY_FIELDS = [
  'canopy_session_recovery',
  'canopy_antigravity_verification',
  'canopy_provider_error_details',
] as const;

function endOf(data: unknown): DaemonAgentHarnessOutcome | undefined {
  const type = field(data, 'type');
  if (type === 'error') return 'failed';
  if (type !== 'result') return undefined;
  if (field(data, 'subtype') === 'cancelled') return 'cancelled';
  return field(data, 'is_error') === true ? 'failed' : 'completed';
}

function endPayload(data: unknown): unknown {
  return fits(data) ? data : { ...Object(data), result: '' };
}

export function createDaemonAntigravityTurnHarness(
  claude: DaemonClaudeTurnHarnessOptions,
  google: DaemonAntigravityTurnInputs,
): DaemonAgentTurnHarness {
  const ending = new Map<string, Promise<unknown>>();

  const run: DaemonAgentTurnHarness['run'] = async ({
    params,
    session: held,
    signal,
    continues: resumed,
    emit,
    accepted,
    bindSteering,
    waits,
  }) => {
    const { launch, model, scope, turnRunId } = params;
    const refusal = hostedAntigravityTurnRefusal(params);
    if (refusal) refuse(`${DAEMON_ANTIGRAVITY_TURN_REFUSED} (${refusal})`);
    if (
      !launch ||
      model === null ||
      held.providerSessionId !== launch.session.providerSessionId
    )
      return 'failed';
    if (!holdsDataDir(claude.dataDir)) refuse(DAEMON_ANTIGRAVITY_DATA_FOLDER);
    const gateway = await google.gatewayRequired(
      scope.workspaceId,
      launch.executionContext,
    );
    if (gateway === 'unread') refuse(DAEMON_ANTIGRAVITY_GATEWAY_UNREAD);
    if (gateway) refuse(DAEMON_ANTIGRAVITY_GATEWAY_REQUIRED);
    const { messageId } = launch.prompt;
    const folders = google.folders(turnRunId);
    if (!folders) return refuse(DAEMON_ANTIGRAVITY_CAPABILITIES_LOST);

    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const key = buildSessionKey(chat.projectId, chat.worktreeId, chat.chatId);
    const earlier = ending.get(key);
    if (
      earlier &&
      (await untilAborted(
        () => earlier.then(() => true),
        signal,
        TEARDOWN_WAIT_MS,
      )) === null
    )
      return signal.aborted
        ? 'cancelled'
        : refuse(DAEMON_ANTIGRAVITY_CHAT_BUSY);

    const text = promptText(params);
    const continues =
      resumed === true || text.endsWith(STOPPED_TURN_CONTINUATION_PROMPT);
    const [cwd, place, attachments] = await Promise.all([
      claude
        .resolveCwd(scope, launch.cwdRootId)
        .then((path) => verifiedCwd(path)),
      google.chats.place(scope),
      continues
        ? undefined
        : google.chats
            .attachments(scope, messageId)
            .catch((error: unknown) =>
              refuse(
                error instanceof CanopyOperationError
                  ? hiddenTurnReason(
                      daemonSecretHiding(claude.secrets, chat),
                      error.payload.message,
                    )
                  : DAEMON_ANTIGRAVITY_ATTACHMENTS_LOST,
              ),
            ),
    ]);
    if (!cwd || signal.aborted) return 'failed';
    const mode = turnMode(claude, params, launch);
    await mode.start();
    if (signal.aborted) return 'cancelled';

    const ended = new AbortController();
    const running = AbortSignal.any([signal, ended.signal]);
    const active = (): boolean => !running.aborted;
    const names = cursorCanopyMcpServerNames();
    const isAsk = (server: string, tool: string): boolean =>
      tool === 'AskUserQuestion' &&
      (server === names.ui || server === claude.toolsNamespace);
    const askName = `mcp__${names.ui}__AskUserQuestion`;
    const isHeldProjectTurn =
      !place.cowork &&
      !isDaemonScopedRun(turnRunId) &&
      (await claude.heldToItsBots?.(scope, messageId)) === true;
    const limit =
      place.cowork || isHeldProjectTurn
        ? projectTurnGate(
            claude.checkProjectTool,
            ordinaryTurnStarter(claude, scope, messageId),
            scope,
            messageId,
            () => mode.current(),
          )
        : undefined;
    const limitBeforeApproval: typeof limit =
      limit &&
      ((call) =>
        call.toolName.startsWith(`mcp__${names.main}__`)
          ? Promise.resolve(null)
          : limit(call));
    const botRefusal = bindClaudeBotTools(
      scope,
      claude.checkBotTool,
      running,
      active,
      () => (waits && active() ? askName : undefined),
      ordinaryTurnStarter(claude, scope, messageId),
      claude.agentCustody,
      undefined,
      () => limitBeforeApproval,
    );
    const suggests =
      !place.cowork && isDaemonWorktreeScope(scope) && claude.startedByPerson
        ? await claude.startedByPerson(scope, messageId)
        : daemonPromptSuggestionsWanted(turnRunId);
    let suggestionOffered = false;
    let suggestionSent: () => void = () => undefined;
    const suggestion = new Promise<void>((resolve) => {
      suggestionSent = resolve;
    });
    const { approvals } = claude;
    if (!approvals) return 'failed';

    const hide = daemonSecretHiding(claude.secrets, chat, cwd);
    const hideInEvents = hideInTurnEvents(claude.secrets, chat, cwd);
    const toolTurn = { cwd, messageId, signal };
    const appToolGrants = createDaemonAppToolGrants({
      serverName: names.main,
      turn: () => (active() ? toolTurn : undefined),
      mode: () => mode.current(),
    });
    const { toolReloads } = google;
    const loadsMoreTools =
      toolReloads !== undefined &&
      isDaemonWorktreeScope(scope) &&
      launch.capabilities.deferredToolsAllowed === true;
    const servers = google.mcpServers?.(turnRunId);
    const mcp = servers && createGatedTurnMcp(servers, google.mcpLauncher);
    const tools = openDaemonAntigravityTools(
      {
        main: (access) =>
          claude.routes.register(
            running,
            undefined,
            {
              ...chat,
              cwdRootId: launch.cwdRootId,
              provider: 'antigravity',
              ...(loadsMoreTools && { loadsMoreTools: true }),
              active,
              turn: () => toolTurn,
              appToolGrants,
              ...(limit && {
                limit,
                workMessages: (): string[] => [messageId],
              }),
            },
            access,
          ),
        ui: (access) =>
          claude.routes.register(
            running,
            waits && {
              requestUserAnswers: questionAnswers(waits, hide),
            },
            undefined,
            access,
          ),
      },
      {
        cowork: place.cowork,
        inTurn: (check) => runWithDaemonAntigravityHost(turn, check),
        approved: appToolGrants.note,
        ...(mcp && { mcp }),
        ...(loadsMoreTools && {
          loadAnswered: (toolUseId: string): void => {
            toolReloads.acknowledge(scope, toolUseId);
          },
        }),
      },
    );
    const sent = daemonTurnPrompt(turnRunId);
    const turn: DaemonAntigravityHostTurn = {
      dataDir: claude.dataDir,
      scope,
      ...(isDaemonScopedRun(turnRunId) && { shortEnvironment: true as const }),
      cwd,
      place,
      folders,
      chats: google.chats,
      carriesHistory: sent?.carriesHistory === true,
      tools,
      connected: async () => {
        try {
          const preferences = await claude.readPreferences();
          return (
            preferences !== undefined &&
            preferences.googleSubscriptionDisconnected !== true
          );
        } catch {
          return false;
        }
      },
      readPreferences: () => claude.readPreferences(),
      openApprovals: () =>
        createDaemonChatTurnApprovalSession({
          port: {
            ...approvals,
            promptMs: Math.min(
              approvals.promptMs ?? APPROVAL_PROMPT_MS,
              APPROVAL_PROMPT_MS,
            ),
          },
          turn: () =>
            active() ? { turnRunId, signal: running, messageId } : undefined,
          ...chat,
          workspaceRoot: cwd,
          provider: 'antigravity',
          policy: daemonTurnApprovalPolicy({
            dataRoot: claude.dataDir,
            workspaceId: scope.workspaceId,
            cwd,
            mode: () => mode.current(),
          }),
          sessionRules: [],
          hide,
          selfAnswered: (check) =>
            waits !== undefined &&
            active() &&
            check.kind === 'mcp' &&
            isAsk(check.server, check.tool ?? ''),
        }),
      toolRefusal: (tool, input) =>
        botRefusal({ ...chat, chatTurn: true, cwd }, tool, input),
      proposePlan: async (proposed) => {
        const plan = hide(proposed)?.value;
        if (typeof plan !== 'string') throw new Error(DAEMON_PLAN_UNHIDDEN);
        await google.proposePlan({
          scope,
          turnRunId,
          plan,
          source: 'antigravity',
        });
      },
      onSuggestions: () => {
        suggestionOffered = true;
      },
      ...(google.openRuntime && { openRuntime: google.openRuntime }),
    };

    const { instructions, model: chosen, session, mode: launchMode } = launch;
    const sessionOptions: AgentSessionOptions = {
      cwd,
      ...chat,
      providerType: 'antigravity',
      executionHarness: 'antigravity',
      assistantMode: 'default',
      planMode: launchMode.planMode === true,
      approvalMode: mode.current(),
      model,
      ...(chosen.thinkingLevel !== null && {
        thinkingLevel: chosen.thinkingLevel,
      }),
      ...(session.providerSessionId !== null && {
        sdkSessionId: session.providerSessionId,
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
      applyGlobalPluginDefaults: false,
      deferredToolsAllowed: loadsMoreTools,
      codeGraphToolsAdvertised:
        launch.capabilities.codeGraphToolsAdvertised === true,
      interfaceTools: [],
      accountProxyRouting: 'off',
    };
    const interfacePort = narrow<AgentSessionHostInterfacePort>(
      'antigravity.interfacePort',
      {
        publishPromptSuggestion: (_target, data) => {
          if (data.turnUserMessageId === messageId && !signal.aborted)
            offerDaemonPromptSuggestion(
              {
                ...chat,
                turnUserMessageId: data.turnUserMessageId,
                text: data.text,
              },
              hide,
            );
          suggestionSent();
        },
        publishIngestionLag: () => undefined,
      },
    );

    const report = (error: unknown): void =>
      google.onError?.(error, 'google-turn:chat');
    let named: string | undefined;
    let replied = false;
    let noted: string | undefined;
    let noting = Promise.resolve();
    const noteSession = (data: unknown): void => {
      if (!sent) return;
      const type = field(data, 'type');
      if (type === 'system' && field(data, 'subtype') === 'init') {
        const id = field(data, 'session_id');
        if (typeof id === 'string' && id !== '') named = id;
      } else if (
        type === 'canopy_assistant_patch' &&
        field(data, 'role') !== 'system'
      )
        replied = true;
      if (!replied || named === undefined || named === noted) return;
      const id = named;
      noted = id;
      noting = noting
        .then(() => google.chats.promptTaken(scope, turnRunId, id, sent.given))
        .catch(report);
    };

    let agent: AgentSession | undefined;
    let unlisten = (): void => undefined;
    const attempt = (): Promise<DaemonAgentHarnessOutcome> =>
      new Promise((resolve, reject) => {
        let open = true;
        let taken = false;
        const early: TurnEvent[] = [];
        const settle = (finish: () => void): void => {
          if (!open) return;
          open = false;
          finish();
        };
        const send = (events: readonly TurnEvent[]): void => {
          for (const payload of events) {
            const terminal = endsTurn(payload);
            if (terminal || fits(payload))
              emit({
                kind: 'transcript',
                terminal,
                payload: terminal ? endPayload(payload) : payload,
              });
          }
        };
        const take = (): void => {
          if (taken) return;
          taken = true;
          accepted();
          for (const data of early.splice(0)) send(hideInEvents.next(data));
        };
        const onEvent = (data: unknown): void => {
          if (!open || !isRecord(data)) return;
          const outcome = endOf(data);
          if (outcome === undefined) {
            noteSession(data);
            const sentBeforeGoogleStarts =
              field(data, 'type') === 'canopy_turn_usage';
            if (!sentBeforeGoogleStarts) take();
            if (taken) send(hideInEvents.next(data));
            else early.push(data);
            return;
          }
          const error = field(data, 'error');
          if (
            !taken &&
            outcome === 'failed' &&
            typeof error === 'string' &&
            error !== '' &&
            RECOVERY_FIELDS.every((name) => field(data, name) === undefined)
          )
            return settle(() =>
              reject(
                new DaemonAgentTurnRefusedError(
                  hiddenTurnReason(hide, error).slice(0, REFUSAL_TEXT_MAX),
                ),
              ),
            );
          if (outcome !== 'cancelled') take();
          if (taken) send(hideInEvents.next(data));
          settle(() => resolve(outcome));
        };
        const stop = (): void => {
          if (open && taken) send(hideInEvents.rest());
          settle(() => resolve('cancelled'));
          void agent?.cancel().catch(() => undefined);
        };
        void getAntigravityWorkerRuntime()
          .providerFor('antigravity', interfacePort)
          .then((provider) => {
            if (signal.aborted) return stop();
            const created = provider.createSession(
              sessionOptions,
              onEvent,
              interfacePort,
            );
            agent = created;
            signal.addEventListener('abort', stop, { once: true });
            unlisten = (): void => signal.removeEventListener('abort', stop);
            created.sendMessage(text, {
              userMessageId: messageId,
              userInitiatedTurn: suggests,
              ...(attachments && { attachments }),
              ...(sent?.carriesHistory && {
                onPromptCompleted: (): Promise<void> =>
                  google.chats.historyDelivered(scope, turnRunId).catch(report),
              }),
            });
          })
          .catch((error: unknown) =>
            settle(() =>
              reject(error instanceof Error ? error : new Error(String(error))),
            ),
          );
      });

    bindSteering?.({
      setApprovalMode: async (requested) => {
        const live = agent;
        if (!live || !active()) throw new Error('No live session.');
        const stored = mode.change(requested);
        await live.setApprovalMode(mode.current());
        await stored;
        await live.setApprovalMode(mode.current());
      },
      target: () => undefined,
      steer: ({ attemptId }) =>
        Promise.resolve({
          kind: 'rejected',
          attemptId,
          reason: 'Google takes a new message only after its turn ends.',
          refusal: chatInputRefusal('steering-unavailable'),
        }),
    });

    try {
      const outcome = await runWithDaemonAntigravityHost(turn, () =>
        runInAgentWorker({ kind: 'turn', runId: turnRunId }, attempt),
      );
      if (outcome === 'completed' && suggests && suggestionOffered)
        await Promise.race([
          suggestion,
          sleep(SUGGESTION_WAIT_MS, undefined, { ref: false }),
        ]);
      return outcome;
    } finally {
      unlisten();
      ended.abort();
      tools.close();
      const live = agent;
      const destroyed = Promise.resolve(live?.destroy())
        .catch(() => undefined)
        .then(() => {
          if (live) unregisterSession(key, live);
          return mcp?.close();
        })
        .catch(() => undefined);
      ending.set(key, destroyed);
      void destroyed.then(() => {
        if (ending.get(key) === destroyed) ending.delete(key);
      });
      await Promise.race([
        Promise.all([destroyed, noting]),
        sleep(TEARDOWN_WAIT_MS, undefined, { ref: false }),
      ]);
    }
  };

  return { run };
}
