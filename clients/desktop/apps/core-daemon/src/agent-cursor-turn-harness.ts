import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  buildSessionKey,
  offerablePromptSuggestion,
} from '@canopy/core-runtime/node/agent/session';
import {
  cursorCanopyMcpServerNames,
  isReadOnlyCursorAppTool,
} from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import { getCursorRuntimeTarget } from '@canopy/desktop-shared/lib/cursor-runtime-targets';
import { CursorEventBuffer } from '@canopy/desktop-shared/node/agent/cursor-event-buffer';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { CURSOR_PLAN_MODE_STEERING } from '@canopy/desktop-shared/node/cursor/headless-policy';
import {
  buildCursorMcpServers,
  resolveMcpExecutable,
} from '@canopy/desktop-shared/node/cursor/mcp-servers';
import {
  cursorProfileFork,
  prepareCursorProfileCapabilities,
  prepareCursorProfileDirectory,
  prepareCursorProfilePrompt,
} from '@canopy/desktop-shared/node/cursor/profile-directory';
import {
  prepareCursorRuntimeEnvironment,
  sanitizeCursorStepEnvironment,
} from '@canopy/desktop-shared/node/cursor/runtime-environment';
import { verifyCursorRuntimeVersion } from '@canopy/desktop-shared/node/cursor/runtime-process';
import {
  authorizeCursorMcpTool,
  authorizeCursorTool,
} from '@canopy/desktop-shared/node/cursor/tool-approval';
import {
  cursorPreviewResults,
  cursorSessionFailure,
  cursorTurnRtk,
  cursorTurnSuggestionText,
  runCursorTurn,
  type CursorTurnGates,
  type CursorTurnMcpSetup,
} from '@canopy/desktop-shared/node/cursor/turn-driver';
import { extractProposedPlan } from '@canopy/execution-engine/codex-plan-mode';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  isLedgerInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import { getRawCursorModelId } from '@canopy/execution-engine/lib/cursor-models';
import { verifiedCwd } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-harness';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentTurnHarness,
  questionAnswers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import { buildLedgerPlanModeInstruction } from '@canopy/execution-engine/lib/ledger-tools/prompt';
import type { LedgerChatToolsSession } from '@canopy/execution-engine/node/ledger-tools/runtime';
import type { CanopyToolOwnCallRunner } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type {
  WorkerAgentCursorFeedback,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import {
  acpOutcome,
  acpProcessOwner,
  acpProcessSpawner,
  acpTurnText,
  fitsAcpFrame,
  openDaemonAcpApprovals,
  startedByAnyoneElse,
  type DaemonAcpBot,
} from './agent-acp-turn-support';
import {
  DAEMON_ACP_TURN_REFUSED,
  daemonAcpTurnRefusal,
} from './agent-acp-turn-admission';
import {
  botTurnOf,
  botTurnToolNames,
  type DaemonBotToolCheck,
  type DaemonTurnStarterReader,
} from './agent-claude-bot-tools';
import {
  daemonPromptSuggestionsWanted,
  offerDaemonPromptSuggestion,
} from './agent-claude-suggestions';
import { turnRtkEnabled } from './agent-claude-turn-admission';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import {
  createDaemonCursorTurnFacts,
  inheritedFolderPlugins,
  type DaemonCursorAppOnlyReason,
} from './agent-cursor-turn-facts';
import { createGatedTurnMcp } from './agent-host-in-process';
import { daemonOpenCodeDataDir } from './agent-opencode-host-ports';
import type { DaemonProviderTurnContext } from './agent-provider-turn-harness';
import {
  daemonSecretHiding,
  DAEMON_PLAN_UNHIDDEN,
  hiddenTurnReason,
  hideInTurnEvents,
  offersAcpSecretTools,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import {
  noteDaemonSecretApprovals,
  noteDaemonSecretStop,
  runsWithoutSecrets,
  turnSecretToolsOf,
} from './agent-secret-turn-tools';
import { endsTurn, type TurnEvent } from './agent-turn-text-masking';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import {
  withProjectEnvironment,
  type DaemonTurnEnvironmentReader,
} from './agent-turn-environment';
import { daemonChatDataDirectory } from './chat-host-ports';
import { readCodexChatMessages } from './codex-chat-messages';
import { createDaemonCodexPlanProposals } from './codex-plan-proposals';
import type {
  DaemonCanopyTurnRoutes,
  DaemonTurnToolLimit,
} from './canopy-tool-server';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import {
  createDaemonAppToolGrants,
  createDaemonToolGrants,
} from './canopy-turn-interface-tools';
import {
  isCoworkTurnChat,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import {
  CURSOR_RUNTIME_STATE_DIR_NAME,
  verifyCursorRuntimeInstalled,
} from './cursor-runtime-probe';
import { applyDaemonGuardedChildEnv } from './egress-policy';
import type { DaemonProjectToolCheck } from './project-turn-tools';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';

export const DAEMON_CURSOR_DISCONNECTED =
  'Connect Cursor in Settings to start chatting.';
export const DAEMON_CURSOR_STARTER_REFUSED =
  'The background service runs a Cursor message only when a person sent it. Send your message again.';
export const DAEMON_CURSOR_CHAT_CHANGED =
  'This Cursor chat uses plugins, inherited skills, a forked history or variables from Settings, which the background service cannot load yet. Nothing was sent.';
export const DAEMON_CURSOR_CHAT_UNREAD =
  "This chat or its settings couldn't be read, so nothing was sent. Send your message again.";
export const DAEMON_CURSOR_BOT_UNPREPARED =
  "This Bot's skills, plugins and MCP servers weren't ready, so your message wasn't sent. Send it again.";
export const DAEMON_CURSOR_COWORK =
  "The background service can't start this Cursor turn in the selected Cowork folder. Nothing was sent.";

function cursorAppOnlyMessage(reason: DaemonCursorAppOnlyReason): string {
  if (reason === 'chat_unread') return DAEMON_CURSOR_CHAT_UNREAD;
  if (reason === 'cowork') return DAEMON_CURSOR_COWORK;
  return `${DAEMON_CURSOR_CHAT_CHANGED} (${reason})`;
}

export interface DaemonCursorBots {
  readonly toolsNamespace: string;
  readonly botTurn: DaemonBotTurnReader;
  readonly checkTool?: DaemonBotToolCheck;
  readonly sources: (turnRunId: string) => OpenCodeTurnSources | undefined;
  readonly turnEnvironment: DaemonTurnEnvironmentReader;
  readonly homeEnvironment: () => Readonly<Record<string, string | undefined>>;
}

export interface DaemonCursorTurnOptions extends Pick<
  DaemonProviderTurnContext,
  | 'directCursorTurn'
  | 'cursorFeedback'
  | 'cursorFolders'
  | 'cursorMcpServers'
  | 'unfilteredEnvironment'
  | 'getRepository'
> {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string>>;
  readonly turnEnvironment?: DaemonTurnEnvironmentReader;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly routes: DaemonCanopyTurnRoutes;
  readonly approvals: DaemonChatTurnApprovalPort;
  readonly turnStarter: DaemonTurnStarterReader;
  readonly checkProjectTool?: DaemonProjectToolCheck;
  readonly storedMode: (
    scope: WorkerAgentTurnScope,
  ) => Promise<ApprovalMode | undefined>;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly chatDirectory: (scope: WorkerAgentTurnScope) => Promise<string>;
  readonly appOnly: (
    scope: WorkerAgentTurnScope,
    cwd: string,
    cowork: boolean,
  ) => Promise<DaemonCursorAppOnlyReason | null>;
  readonly proposePlan: (proposal: {
    readonly scope: WorkerAgentTurnScope;
    readonly turnRunId: string;
    readonly plan: string;
    readonly source: 'cursor';
  }) => Promise<void>;
  readonly secrets?: DaemonTurnSecrets;
  readonly bots?: DaemonCursorBots;
  readonly mcpLauncher?: Parameters<typeof createGatedTurnMcp>[1];
  readonly runtime?: typeof verifyCursorRuntimeInstalled;
  readonly verifyVersion?: typeof verifyCursorRuntimeVersion;
  readonly runTurn?: typeof runCursorTurn;
}

function cursorCowork(scope: WorkerAgentTurnScope, cwdRootId: string): boolean {
  return isCoworkTurnChat({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    cwdRootId,
  });
}

const QUESTION_TOOL = CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question;

const CHATS_WITH_NOTICES_MAX = 256;

interface CursorBot {
  readonly bots: DaemonCursorBots;
  readonly checks: DaemonAcpBot;
}

function cursorBotOf(
  { bots }: Pick<DaemonCursorTurnOptions, 'bots'>,
  { scope, launch }: WorkerAgentTurnRunParams,
  asksQuestions: boolean,
): CursorBot | undefined {
  const held =
    bots && launch && botTurnOf(bots, scope, launch.prompt.messageId);
  return (
    held && {
      bots,
      checks: {
        held: { ...held, ownToolsAskLater: true },
        ...(bots.checkTool && { check: bots.checkTool }),
        ...(asksQuestions && { question: QUESTION_TOOL.claudeToolName }),
      },
    }
  );
}

const named = (names: readonly string[]): string =>
  `${names.join(', ')} MCP ${names.length === 1 ? 'server' : 'servers'}`;

function toolSteering(
  { main, ui }: ReturnType<typeof cursorCanopyMcpServerNames>,
  mcp: Pick<CursorTurnMcpSetup, 'appToolsAvailable' | 'pluginServerNames'>,
  loadsCapabilities: boolean,
): string {
  const native =
    'This local Cursor chat supports native Read, Grep, Glob, List, ReadLints (zero files means no lint coverage), Write, Delete, Shell, Fetch, WebFetch, and WebSearch';
  const loaded = loadsCapabilities
    ? ' Selected skills and slash commands are loaded by Cursor itself.'
    : '';
  const last = 'Do not work around a denied operation.';
  const { pluginServerNames: servers } = mcp;
  if (mcp.appToolsAvailable)
    return `${native}, plus the MCP tools on the ${main} and ${ui} servers${servers.length > 0 ? ` and the ${named(servers)}` : ''}; call them directly when they fit the task.${loaded} Native Cursor subagents are unavailable. ${last}`;
  return servers.length > 0
    ? `${native}, plus the MCP tools on the ${named(servers)}.${loaded} The app's own tools and subagents are unavailable. ${last}`
    : `${native}.${loaded} Other tools, plugins, MCP, and subagents are unavailable. ${last}`;
}

function botToolSteering({
  main,
  ui,
}: ReturnType<typeof cursorCanopyMcpServerNames>): string {
  return `In this Cursor chat the Orchestrator tools are MCP tools titled "${main}: <Name>" (for example "${main}: GetCurrentUiState") and "${ui}: AskUserQuestion". SearchDeferredTools and LoadDeferredTools are unavailable here; work with the tools already listed.`;
}

function endedOrAborted(
  previous: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const settle = (): void => {
      signal.removeEventListener('abort', settle);
      resolve();
    };
    signal.addEventListener('abort', settle, { once: true });
    void previous.then(settle);
  });
}

export function createDaemonCursorTurnHarness(
  options: DaemonCursorTurnOptions,
): DaemonAgentTurnHarness {
  const { dataRoot, os } = options;
  const ending = new Map<string, Promise<void>>();
  const announced = new Map<string, Set<string>>();
  const notYetAnnounced = (
    chat: string,
    notices: readonly string[],
  ): string[] => {
    const known = announced.get(chat) ?? new Set();
    announced.delete(chat);
    announced.set(chat, known);
    const [oldest] = announced.keys();
    if (announced.size > CHATS_WITH_NOTICES_MAX && oldest !== undefined)
      announced.delete(oldest);
    const fresh = notices.filter((notice) => !known.has(notice));
    for (const notice of fresh) known.add(notice);
    return fresh;
  };
  const refuse = (message: string): never => {
    throw new DaemonAgentTurnRefusedError(message);
  };
  const refusalOf = (
    params: WorkerAgentTurnRunParams,
  ): ReturnType<typeof daemonAcpTurnRefusal> =>
    daemonAcpTurnRefusal('cursor', params, options.bots !== undefined);

  const check = async (
    params: WorkerAgentTurnRunParams,
  ): Promise<
    | string
    | {
        readonly cwd: string;
        readonly rawModelId: string;
        readonly rtkEnabled: boolean;
        readonly preferences: PreferencesData;
      }
  > => {
    const { launch, scope, model } = params;
    const refusal = refusalOf(params);
    if (refusal !== null || !launch || model === null)
      return `${DAEMON_ACP_TURN_REFUSED} (${refusal ?? 'model'})`;
    const rawModelId = getRawCursorModelId(model);
    if (rawModelId === undefined)
      return 'Choose a Cursor model to use Cursor account billing.';
    const [preferences, elsewhere] = await Promise.all([
      options.readPreferences(),
      !isBotProjectId(scope.workspaceId) &&
        startedByAnyoneElse(options.turnStarter, params),
    ]);
    if (preferences?.cursorEnabled !== true) return DAEMON_CURSOR_DISCONNECTED;
    const cowork = cursorCowork(scope, launch.cwdRootId);
    const isLimited =
      options.checkProjectTool !== undefined &&
      (cowork || !isDaemonScopedRun(params.turnRunId));
    if (elsewhere && !isLimited) return DAEMON_CURSOR_STARTER_REFUSED;
    const cwd = await verifiedCwd(
      await options.resolveCwd(scope, launch.cwdRootId).catch(() => null),
    );
    if (!cwd) return "This chat's folder could not be found.";
    const appOnly = await options.appOnly(scope, cwd, cowork);
    return appOnly === null
      ? {
          cwd,
          rawModelId,
          preferences,
          rtkEnabled: turnRtkEnabled(launch, preferences),
        }
      : cursorAppOnlyMessage(appOnly);
  };

  const run: DaemonAgentTurnHarness['run'] = async ({
    params,
    session,
    signal,
    emit,
    accepted,
    waits,
    bindSteering,
  }) => {
    const { launch, scope, model } = params;
    if (
      !launch ||
      model === null ||
      session.providerSessionId !== launch.session.providerSessionId
    )
      return refuse(`${DAEMON_ACP_TURN_REFUSED} (session)`);
    const checked = await check(params);
    if (typeof checked === 'string') return refuse(checked);
    const { cwd, rawModelId } = checked;
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const hide = daemonSecretHiding(options.secrets, chat, cwd);
    const rtk = checked.rtkEnabled ? cursorTurnRtk() : undefined;
    const bot = cursorBotOf(options, params, waits !== undefined);
    const sources = bot?.bots.sources(params.turnRunId);
    if (bot && !sources) return refuse(DAEMON_CURSOR_BOT_UNPREPARED);
    signal.throwIfAborted();

    const cowork = cursorCowork(scope, launch.cwdRootId);
    const toolSurface = cowork ? 'cursor-acp-standalone' : 'cursor-acp';
    const offered: ReadonlySet<string> = new Set(
      CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[toolSurface],
    );
    const planMode = launch.mode.planMode === true;
    const { thinkingLevel } = launch.model;
    const key = buildSessionKey(
      scope.workspaceId,
      scope.worktreeId,
      scope.chatId,
    );
    const { directory: profileDir, confirmResume } =
      await prepareCursorProfileDirectory(
        await options.chatDirectory(scope),
        createHash('sha256')
          .update(JSON.stringify([key, cwd]))
          .digest('hex'),
        cwd,
        {
          ...(session.providerSessionId !== null && {
            sessionId: session.providerSessionId,
          }),
        },
      );
    let owedCoversFork = false;
    const fork =
      options.getRepository &&
      cursorProfileFork(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        },
        async (fullTranscript) => {
          const repository =
            options.getRepository?.() ?? refuse(DAEMON_CURSOR_CHAT_UNREAD);
          const { tabsFile } = await repository.getState(
            { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
            { chatIds: [] },
            { initializeIfMissing: false },
          );
          const tab = tabsFile.tabs.find(({ id }) => id === scope.chatId);
          if (!tab || tab.kind === 'file')
            return refuse(DAEMON_CURSOR_CHAT_UNREAD);
          owedCoversFork ||= tab.providerSwitchSeedPending === true;
          if (owedCoversFork) return { ...tab, forkedFrom: undefined };
          if (!fullTranscript) return tab;
          if (!tab.forkedFrom || tab.forkedFrom.continuedFromProvider)
            return refuse(DAEMON_CURSOR_CHAT_UNREAD);
          const { messages } = await readCodexChatMessages(repository, scope);
          return { ...tab, messages };
        },
      );
    const target =
      getCursorRuntimeTarget(os, process.arch) ??
      refuse('Cursor chat is not available on this device.');
    const runtime = await (options.runtime ?? verifyCursorRuntimeInstalled)({
      dataRoot,
      os,
      arch: process.arch,
      signal,
    });
    const project = bot
      ? await bot.bots.turnEnvironment(params, signal)
      : await options.turnEnvironment?.(params, signal, {
          includeGitHubToken: false,
        });
    const variables = sanitizeCursorStepEnvironment(
      project?.variables ?? {},
      true,
    );
    const env = applyDaemonGuardedChildEnv(
      await prepareCursorRuntimeEnvironment(
        join(dataRoot, CURSOR_RUNTIME_STATE_DIR_NAME),
        withProjectEnvironment(options.environment, variables, os === 'win32'),
        os,
        { homeOverlay: join(profileDir, 'home') },
      ),
    );
    const capabilities =
      bot &&
      sources &&
      (await prepareCursorProfileCapabilities(
        join(profileDir, 'home'),
        acpTurnText(params),
        sources,
        bot.bots.homeEnvironment(),
        signal,
      ));
    let prompt = capabilities?.text ?? acpTurnText(params);
    const pluginNotices: string[] = [];
    if (!bot && options.cursorFolders) {
      const folders = options.cursorFolders(params.turnRunId);
      if (!folders || !options.unfilteredEnvironment)
        return refuse(DAEMON_CURSOR_CHAT_UNREAD);
      for (const { name, reason: location } of folders.skippedMcpServers ??
        []) {
        if (location === 'tool-policy') continue;
        const where =
          location === 'absolute'
            ? ''
            : location === 'relative'
              ? ' relative to its own directory'
              : ' on PATH';
        pluginNotices.push(
          `MCP server "${name}" command was not found${where} and was skipped.`,
        );
      }
      const homeEnvironment = options.unfilteredEnvironment();
      const inherited = await inheritedFolderPlugins(
        dataRoot,
        homeEnvironment,
        cwd,
        folders,
        checked.preferences,
      );
      if (typeof inherited === 'string')
        return refuse(hiddenTurnReason(hide, inherited));
      const prepared = await prepareCursorProfilePrompt(
        join(profileDir, 'home'),
        prompt,
        { skills: folders.skills, plugins: [...folders.plugins, ...inherited] },
        homeEnvironment,
        signal,
        cowork
          ? (notice): void => {
              pluginNotices.push(hiddenTurnReason(hide, notice));
            }
          : undefined,
      );
      if (prepared === undefined)
        return refuse(
          "Cursor couldn't load all of this chat's skills and commands. Nothing was sent.",
        );
      prompt = prepared;
    }
    const providerProcess = {
      spawner: acpProcessSpawner(cwd),
      owner: acpProcessOwner('cursor'),
    };
    await (options.verifyVersion ?? verifyCursorRuntimeVersion)(
      providerProcess,
      runtime.launch,
      env,
      signal,
      runtime.version,
    );
    signal.throwIfAborted();

    const mode = bot ? 'app-advisor' : 'default';
    const names = cursorCanopyMcpServerNames(mode);
    const servers = options.cursorMcpServers?.(params.turnRunId);
    const turnMcp = servers && createGatedTurnMcp(servers, options.mcpLauncher);
    const approvals = await openDaemonAcpApprovals({
      provider: 'cursor',
      hide,
      ...(bot && { bot: bot.checks }),
      port: options.approvals,
      turnStarter: options.turnStarter,
      ...(options.checkProjectTool && {
        checkProjectTool: options.checkProjectTool,
      }),
      storedMode: options.storedMode,
      dataRoot,
      params,
      cwd,
      signal,
    });
    const routes: { close(): void }[] = [];
    let ledger: LedgerChatToolsSession | null = null;
    let toolsClosed = false;
    const closeTools = (): void => {
      toolsClosed = true;
      approvals.dispose();
      ledger?.dispose();
      ledger = null;
      for (const route of routes.splice(0)) route.close();
    };
    bindSteering?.({
      setApprovalMode: (mode) => approvals.setMode(mode),
      target: () => undefined,
      steer: ({ attemptId }) => {
        const reason = chatInputRefusal('steering-unavailable');
        return Promise.resolve({
          kind: 'rejected',
          attemptId,
          reason: reason.summary,
          refusal: reason,
        });
      },
    });

    const previews = cursorPreviewResults();
    let appRouteAvailable = false;
    let taken = false;
    let running = 0;
    const hideInEvents = hideInTurnEvents(options.secrets, chat, cwd);
    const send = (events: readonly TurnEvent[]): void => {
      for (const payload of events) {
        const terminal = endsTurn(payload);
        if (terminal || fitsAcpFrame(payload))
          emit({ kind: 'transcript', terminal, payload });
      }
    };
    const post = (event: TurnEvent): void =>
      send(
        hideInEvents.next({
          ...event,
          provider: 'cursor',
          canopy_turn_user_message_id: launch.prompt.messageId,
        }),
      );
    const buffer = new CursorEventBuffer((event) => {
      post(event);
      return Promise.resolve();
    });
    const emitTurn = (event: Record<string, unknown>): Promise<void> => {
      if (!taken) {
        taken = true;
        accepted();
        post({ type: 'canopy_cursor_usage', usage: null });
      }
      return buffer.push(previews.project(event));
    };

    const toolTurn = {
      cwd,
      messageId: launch.prompt.messageId,
      signal,
      turnRunId: params.turnRunId,
    };
    const grantsFor = {
      turn: (): typeof toolTurn | undefined =>
        signal.aborted ? undefined : toolTurn,
      mode: (): ApprovalMode => approvals.mode.current(),
    };
    const appToolGrants = createDaemonAppToolGrants({
      serverName: names.main,
      ...grantsFor,
    });
    const botToolGrants =
      options.bots &&
      bot &&
      createDaemonToolGrants(
        botTurnToolNames(options.bots.toolsNamespace),
        grantsFor,
      );
    const isAllowed = async (
      gates: CursorTurnGates,
      identity: string,
      call: {
        readonly server: string;
        readonly tool: string;
        readonly args: unknown;
      },
      toolCallId: string,
    ): Promise<true | string | undefined> => {
      if (gates.consumeAllowance(identity)) return true;
      const decision = await authorizeCursorMcpTool(call, {
        approval: approvals.session,
        toolCallId,
        cwd,
        planMode,
        mode,
        toolSurface,
        signal: gates.signal,
      });
      if (decision.stopTurn) gates.abort();
      gates.recordGateDecision(identity, decision.decision);
      return decision.decision === 'allow' && !gates.signal.aborted
        ? true
        : decision.message;
    };
    const authorize = (
      gates: CursorTurnGates,
      server: string,
      identityOf: (call: Parameters<CanopyToolOwnCallRunner>[0]) => string = ({
        name,
        args,
      }) =>
        server === names.ui && name === QUESTION_TOOL.displayName
          ? gates.appToolCallIdentity('ask_user_question', args)
          : gates.pluginCallIdentity(server, name, args),
    ): CanopyToolOwnCallRunner => {
      return async (call, execute) => {
        const denied = {
          isError: true,
          text: `${call.name} was denied.`,
        };
        if (gates.signal.aborted || signal.aborted) return denied;
        const allowed = await isAllowed(
          gates,
          identityOf(call),
          { server, tool: call.name, args: call.args },
          call.callId,
        );
        if (allowed !== true)
          return { isError: true, text: allowed ?? denied.text };
        (botToolGrants ?? appToolGrants).note({
          toolName: `mcp__${server}__${call.name}`,
          input: call.args,
          toolUseId: call.callId,
        });
        running += 1;
        try {
          return await execute();
        } finally {
          running -= 1;
        }
      };
    };

    const prepareMcp = async (
      capabilitiesOfCursor: { http?: boolean; sse?: boolean } | undefined,
      gates: CursorTurnGates,
    ): Promise<CursorTurnMcpSetup> => {
      const urls: string[] = [];
      const limitFor = (
        server: string,
        allows: DaemonTurnToolLimit['allows'],
      ): DaemonTurnToolLimit => ({
        allows,
        run: (call, execute) =>
          authorize(gates, server, () =>
            gates.appToolCallIdentity(call.key, call.args),
          )(call, execute),
        ...(bot && { runOwn: authorize(gates, server) }),
      });
      const canopy = await (async (): Promise<
        Parameters<typeof buildCursorMcpServers>[0]['canopy']
      > => {
        if (capabilitiesOfCursor?.http !== true) return null;
        const secretTools =
          !runsWithoutSecrets(params.turnRunId) &&
          offersAcpSecretTools(options.secrets, chat, model);
        if (secretTools)
          routes.push(
            {
              close: noteDaemonSecretApprovals(chat, {
                session: approvals.session,
                mode: () => approvals.mode.current(),
                agentName: 'Cursor',
              }),
            },
            { close: noteDaemonSecretStop(chat, () => gates.abort()) },
          );
        const session: DaemonTurnToolSession = {
          ...chat,
          ...(secretTools && turnSecretToolsOf(params.turnRunId)),
          cwdRootId: launch.cwdRootId,
          provider: 'cursor',
          active: () => !signal.aborted && !gates.signal.aborted,
          turn: () => toolTurn,
          ...(approvals.limit && {
            limit: approvals.limit,
            workMessages: () => [launch.prompt.messageId],
          }),
          ...(botToolGrants
            ? { botToolGrants, smallImages: (): boolean => true }
            : { appToolGrants }),
        };
        const main = options.routes.register(
          gates.signal,
          undefined,
          session,
          undefined,
          limitFor(
            names.main,
            (tool) =>
              !bot &&
              offered.has(tool) &&
              (!planMode ||
                isReadOnlyCursorAppTool(tool) ||
                isLedgerInjectedToolKey(tool)),
          ),
        );
        routes.push(main);
        if (main.ledger?.mayExpose() && !cowork) {
          const opened = await main.ledger.open({
            readSettings: () => ({
              model,
              thinkingEffort: thinkingLevel,
              planMode,
            }),
          });
          if (toolsClosed || gates.signal.aborted) opened?.dispose();
          else ledger = opened;
        }
        const ui = options.routes.register(
          gates.signal,
          waits && {
            requestUserAnswers: questionAnswers(waits, hide),
          },
          bot || secretTools ? session : undefined,
          undefined,
          limitFor(
            names.ui,
            (tool) =>
              tool === 'ask_user_question' ||
              (!bot && tool === 'request_secrets'),
          ),
          'question',
        );
        routes.push(ui);
        urls.push(main.url, ui.url);
        const token = ({ authorization }: typeof ui): string =>
          authorization.replace(/^Bearer /, '');
        return {
          mainUrl: main.url,
          uiUrl: ui.url,
          authToken: token(main),
          uiAuthToken: token(ui),
        };
      })();
      const opened = await turnMcp?.open();
      const built = await buildCursorMcpServers({
        canopy,
        mode,
        resolvedMcpServers: opened?.mcpServers ?? {},
        capabilities: capabilitiesOfCursor,
        resolveExecutable: (command, base) =>
          isAbsolute(command)
            ? Promise.resolve(command)
            : resolveMcpExecutable(command, env.PATH, base ?? cwd, cwd),
      });
      const own = built.servers.filter(
        ({ name }) => name !== names.main && name !== names.ui,
      );
      const nameByUrl = new Map(
        own.flatMap((server) =>
          'url' in server ? [[server.url, server.name] as const] : [],
        ),
      );
      appRouteAvailable = !bot && canopy !== null;
      turnMcp?.gateWith(async ({ proxyUrl, tool, args }) => {
        const server = nameByUrl.get(proxyUrl);
        return (
          server !== undefined &&
          !gates.signal.aborted &&
          (await isAllowed(
            gates,
            gates.pluginCallIdentity(server, tool, args),
            { server, tool, args },
            `plugin-tool-${randomUUID()}`,
          )) === true
        );
      });
      return {
        observesHttpDispatch: (url) => urls.includes(url) || nameByUrl.has(url),
        hasPendingHttpRequests: () => running > 0,
        servers: built.servers,
        notes: built.notes,
        notices: [
          ...(capabilities?.notices ?? []),
          ...(canopy
            ? []
            : [
                "Cursor did not advertise HTTP MCP support, so the app's own tools are unavailable in this session.",
              ]),
          ...pluginNotices,
          ...built.warnings,
        ],
        appToolsAvailable: canopy !== null,
        pluginServerNames: own.map(({ name }) => name),
      };
    };

    let advertised: ReadonlySet<string> | undefined;
    let announceLater: ((text: string) => void) | undefined;
    const reportUnloaded = (): void => {
      if (!advertised || !announceLater || !capabilities) return;
      const missing = Array.from(capabilities.invocable)
        .filter(([id]) => advertised?.has(id) !== true)
        .filter(([id]) => notYetAnnounced(key, [`unloaded:${id}`]).length > 0)
        .map(([id, label]) => `${label} (/${id})`);
      if (missing.length > 0)
        announceLater(`Cursor did not load: ${missing.join(', ')}.\n\n`);
    };
    let suggestion: string | null = null;
    let continued = false;
    const feedback = !bot && !cowork ? options.cursorFeedback : undefined;
    let observation:
      | Extract<WorkerAgentCursorFeedback, { action: 'refused' }>['observation']
      | undefined;

    try {
      const direct =
        !bot && !cowork && options.directCursorTurn
          ? await options.directCursorTurn(scope, launch.prompt.messageId)
          : undefined;
      const suggests =
        direct === undefined
          ? daemonPromptSuggestionsWanted(params.turnRunId)
          : direct && checked.preferences.promptSuggestionsEnabled !== false;
      const outcome = await (options.runTurn ?? runCursorTurn)(
        {
          cwd,
          text: prompt,
          launch: runtime.launch,
          providerProcess,
          env,
          hookRuntime: join(
            dirname(runtime.launch.command),
            target.hookRuntime,
          ),
          profileDir,
          rawModelId,
          model,
          ...(thinkingLevel !== null &&
            isThinkingLevel(thinkingLevel) && {
              thinkingLevel,
              lowersThinkingLevel: true,
            }),
          ...(session.providerSessionId !== null && {
            sessionId: session.providerSessionId,
          }),
          requireExistingSession: confirmResume !== undefined,
          resumeInterruptedChat: direct ?? true,
          signal,
        },
        {
          clientName: 'canopy-cursor-chat',
          onAuthenticate: async () => {
            const answer = await feedback?.({ action: 'observe' }, signal);
            if (answer?.status === 'cursor.feedback')
              observation = answer.observation;
          },
          rtk: () => rtk,
          planMode,
          onContinuation: () => {
            continued = true;
          },
          ...(suggests && {
            onPromptSuggestions: (given): void => {
              if (!continued) suggestion = cursorTurnSuggestionText(given);
            },
          }),
          onToolInvocation: (invocation) =>
            previews.observe(
              invocation,
              appRouteAvailable ? toolSurface : undefined,
            ),
          onAvailableCommands: (commands) => {
            advertised = new Set(commands);
            reportUnloaded();
          },
          authorizeNative: (payload, context) =>
            authorizeCursorTool(payload, {
              cwd,
              approval: approvals.session,
              planMode,
              signal: context.signal,
            }),
          authorizeMcp: (call, context) =>
            authorizeCursorMcpTool(call, {
              approval: approvals.session,
              toolCallId: context.toolCallId,
              cwd,
              planMode,
              mode,
              toolSurface,
              signal: context.signal,
            }),
          allowsNativeLintPaths: async (paths) => {
            for (const path of paths) {
              const { check } = approvalCheckForClaudeTool(
                'Read',
                { file_path: path },
                cwd,
              );
              if (
                check.kind !== 'tool' ||
                !check.readPath ||
                !(await approvals.allowsUnasked(check))
              )
                return false;
            }
            return true;
          },
          prepareMcp,
          beforePrompt: async ({ sessionId, contextLost, mcp, announce }) => {
            await confirmResume?.();
            if (contextLost)
              announce(
                'Earlier Cursor context could not be restored, so this turn starts a new Cursor session.\n\n',
              );
            announceLater = announce;
            reportUnloaded();
            const notices = notYetAnnounced(key, mcp.notices);
            if (notices.length > 0)
              announce(
                `Some selections are not available in Cursor chats:\n- ${notices.join('\n- ')}\n\n`,
              );
            const inheritedContext = await fork?.prompt(
              profileDir,
              sessionId,
              launch.prompt.messageId,
            );
            if (inheritedContext)
              announce(
                'Saved conversation context was copied to this independent session. Hidden Cursor state was not copied.\n\n',
              );
            const hint = await ledger?.assignmentHint();
            const { instructions } = launch;
            return {
              inheritedContext,
              instructions: [
                instructions.systemPromptAppend,
                instructions.globalInstructionsBlock ??
                  instructions.globalInstructionsSnapshot,
                bot && mcp.appToolsAvailable ? botToolSteering(names) : null,
                ledger?.systemPrompt(),
                planMode ? CURSOR_PLAN_MODE_STEERING : null,
                planMode && ledger
                  ? buildLedgerPlanModeInstruction('cursor')
                  : null,
                toolSteering(names, mcp, capabilities?.loadsAny === true),
                hint,
              ]
                .filter(Boolean)
                .join('\n\n'),
            };
          },
          emit: emitTurn,
          onUsage: (usage) => emitTurn({ type: 'canopy_cursor_usage', usage }),
          onRevoked: closeTools,
          cleanup: async () => {
            closeTools();
            await turnMcp?.close();
          },
        },
      );
      if (observation && outcome.loginRefused)
        await feedback?.({ action: 'refused', observation }, signal);
      const policy =
        outcome.actionRequired === 'config'
          ? await feedback?.({ action: 'config', model }, signal)
          : undefined;
      const failure =
        cursorSessionFailure(outcome, confirmResume !== undefined) ??
        (policy?.status === 'cursor.feedback' ? policy.message : undefined) ??
        outcome.message;
      if (
        (outcome.inheritedContextDelivered ||
          (owedCoversFork && !outcome.isError && !outcome.cancelled)) &&
        outcome.sessionId
      )
        await fork?.delivered(profileDir, outcome.sessionId);
      await buffer.flush();
      if (!taken) {
        if (signal.aborted || outcome.cancelled) return 'cancelled';
        return refuse(failure || 'Cursor chat failed.');
      }
      const ended = acpOutcome(signal, outcome.cancelled, outcome.isError);
      const proposed =
        planMode &&
        ended === 'completed' &&
        !outcome.integrityFailure &&
        outcome.stopReason === 'end_turn'
          ? extractProposedPlan(
              outcome.planResponseText ?? outcome.responseText,
            )
          : undefined;
      const plan = proposed && hide(proposed)?.value;
      if (proposed && typeof plan !== 'string') {
        post({ type: 'error', error: DAEMON_PLAN_UNHIDDEN });
        return 'failed';
      }
      if (typeof plan === 'string' && plan)
        await options.proposePlan({
          scope,
          turnRunId: params.turnRunId,
          plan,
          source: 'cursor',
        });
      post(
        ended === 'failed'
          ? {
              type: 'error',
              error: failure,
              ...(outcome.providerErrorDetails && {
                message_id: params.turnRunId,
                canopy_provider_error_details: outcome.providerErrorDetails,
              }),
            }
          : {
              type: 'result',
              is_error: false,
              result:
                ended === 'cancelled' ? 'Turn cancelled' : outcome.message,
              ...(ended === 'cancelled' && { subtype: 'cancelled' }),
              ...(outcome.sessionId && { session_id: outcome.sessionId }),
            },
      );
      const nextPrompt = offerablePromptSuggestion(suggestion);
      if (ended === 'completed' && nextPrompt !== null)
        offerDaemonPromptSuggestion(
          {
            ...chat,
            turnUserMessageId: launch.prompt.messageId,
            text: nextPrompt,
          },
          hide,
        );
      return ended;
    } catch (error) {
      await buffer.flush().catch(() => undefined);
      send(hideInEvents.rest());
      const reason = hiddenTurnReason(
        hide,
        error instanceof Error ? error.message : 'Cursor chat failed.',
      );
      if (!taken || signal.aborted) return refuse(reason);
      send([
        {
          type: 'error',
          error: reason,
          provider: 'cursor',
          canopy_turn_user_message_id: launch.prompt.messageId,
        },
      ]);
      return 'failed';
    } finally {
      closeTools();
      await turnMcp?.close().catch(() => undefined);
    }
  };

  return {
    refusal: (params) => {
      const refusal = refusalOf(params);
      return refusal && `${DAEMON_ACP_TURN_REFUSED} (${refusal})`;
    },
    prepare: async (params) => {
      const checked = await check(params);
      return typeof checked === 'string' ? checked : null;
    },
    run: async (input) => {
      const { workspaceId: projectId, worktreeId, chatId } = input.params.scope;
      const chat = JSON.stringify(input.params.scope);
      const previous = ending.get(chat);
      let done = (): void => undefined;
      const mine = new Promise<void>((resolve) => {
        done = resolve;
      });
      const tail = Promise.all([previous, mine]).then(() => undefined);
      ending.set(chat, tail);
      try {
        if (previous) await endedOrAborted(previous, input.signal);
        input.signal.throwIfAborted();
        return await run(input);
      } catch (error) {
        if (input.signal.aborted) return 'cancelled';
        if (error instanceof DaemonAgentTurnRefusedError) throw error;
        return refuse(
          hiddenTurnReason(
            daemonSecretHiding(options.secrets, {
              projectId,
              worktreeId,
              chatId,
            }),
            error instanceof Error ? error.message : 'Cursor chat failed.',
          ),
        );
      } finally {
        done();
        void tail.then(() => {
          if (ending.get(chat) === tail) ending.delete(chat);
        });
      }
    },
  };
}

export const DAEMON_CURSOR_NOT_SERVED =
  "The background service can't run Cursor chats here, so nothing was sent.";

const notServed: DaemonAgentTurnHarness = {
  refusal: () => DAEMON_CURSOR_NOT_SERVED,
  run: () =>
    Promise.reject(new DaemonAgentTurnRefusedError(DAEMON_CURSOR_NOT_SERVED)),
};

export function loadDaemonCursorTurnHarness(
  context: DaemonProviderTurnContext,
): DaemonAgentTurnHarness {
  const {
    routes,
    storedMode,
    readPreferences,
    getRepository,
    hasSettingsVariables,
    unfilteredEnvironment,
  } = context;
  if (
    context.agentCustody === 'daemon' ||
    !routes ||
    !storedMode ||
    !readPreferences ||
    !getRepository ||
    !hasSettingsVariables ||
    !unfilteredEnvironment
  )
    return notServed;
  return createDaemonCursorTurnHarness({
    ...context,
    ...(context.cursorBots && { bots: context.cursorBots }),
    routes,
    storedMode,
    readPreferences,
    chatDirectory: (scope) =>
      isBotProjectId(scope.workspaceId)
        ? Promise.resolve(
            daemonOpenCodeDataDir(
              context.dataRoot,
              scope.workspaceId,
              scope.worktreeId,
            ),
          )
        : daemonChatDataDirectory(scope),
    appOnly: createDaemonCursorTurnFacts({
      dataRoot: context.dataRoot,
      environment: unfilteredEnvironment,
      getRepository,
      readPreferences,
      hasSettingsVariables,
      readsForks: true,
      preparesFolders: context.cursorFolders !== undefined,
      readsProjectVariables: context.turnEnvironment !== undefined,
    }),
    proposePlan: createDaemonCodexPlanProposals({ getRepository }),
  });
}
