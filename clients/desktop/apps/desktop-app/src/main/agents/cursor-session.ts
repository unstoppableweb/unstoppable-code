import { getAttentionTracker } from '../services/attention-tracker';
import {
  artifactRepublishRuntimeFields,
  unattendedPluginOptions,
} from '@canopy/core-runtime/node/agent/session';
import {
  PIPELINE_EDITOR_TOOL_REGISTRY,
  type PipelineEditorToolKey,
} from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import { CURSOR_PLAN_MODE_STEERING } from '@canopy/desktop-shared/node/cursor/headless-policy';
import { prepareCursorProfileDirectory } from '@canopy/desktop-shared/node/cursor/profile-directory';
import { extractProposedPlan } from '@canopy/execution-engine/codex-plan-mode';
import { type PlanExitRequestEvent } from '@canopy/desktop-shared/types';
import { commitPendingPlanExit } from '../services/chat-state-plan-exit';
import { chatVisualsPromptEligible } from '../lib/chat-visuals-feature-flag';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { randomUUID } from 'node:crypto';
import { managedDelegationEnabled } from './delegation/gate';
import type { ManagedDelegationSession } from './delegation/service';
import {
  getRawCursorModelId,
  isCursorModel,
} from '@canopy/execution-engine/lib/cursor-models';
import type { AgentInterfacePort } from './agent-interface-port';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  APP_ADVISOR_TOOL_REGISTRY,
  type AppAdvisorToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  cursorCanopyMcpServerNames,
  type CursorCanopyServerMode,
  type CursorCanopyToolSurface,
} from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import {
  getCursorModelEntries,
  getEffectiveSupportedThinkingLevelsForModel,
  hasAnySelections,
  initCursorModels,
  STANDALONE_CHAT_PROJECT_ID,
  type ApprovalMode,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionOptions,
  AgentSessionSendOptions,
} from '@canopy/core-runtime/node/agent/session';
import { CursorEventBuffer } from '@canopy/desktop-shared/node/agent/cursor-event-buffer';
import {
  acpChatTurnSuggestions,
  type AcpChatTurnSuggestions,
} from '@canopy/desktop-shared/node/agent/acp-prompt-suggestions';
import { type ApprovalSessionHandle } from '../approvals/approval-service';
import {
  cursorPreviewResults,
  cursorSessionFailure,
  cursorTurnRtk,
  runCursorTurn,
  type CursorTurnGates,
  type CursorTurnMcpSetup,
} from '@canopy/desktop-shared/node/cursor/turn-driver';
import {
  getTurnLifecycleProducer,
  releaseTurnLifecycleProducer,
} from '@canopy/core-runtime/node/agent/session';
import {
  authorizeCursorMcpTool,
  authorizeCursorTool,
} from '@canopy/desktop-shared/node/cursor/tool-approval';
import { buildCursorMcpServers } from '@canopy/desktop-shared/node/cursor/mcp-servers';
import {
  createCursorForkContext,
  cursorProcessForWorkerRun,
  recordCursorMcpCapabilities,
  resolveMcpExecutable,
} from '@canopy/core-runtime/node/agent/providers/cursor';
import {
  getCursorAccountGeneration,
  getManagedCursorRuntime,
} from '../cursor/connection';
import { beginCursorSignInObservation } from '../cursor/sign-in-state';
import { cursorLoginRefused } from '../cursor/turn-feedback';
import { cursorDataPolicyMessage } from '../cursor/model-data-policy';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { clampThinkingLevelToDeclared } from '@canopy/protocol/thinking';
import type { TurnBinding } from '@canopy/protocol/canopy-core';
import {
  buildCoworkInjectedToolPrompt,
  buildLedgerPlanModeInstruction,
  buildWorktreeInjectedToolPrompt,
} from '../canopy-tools/prompting';
import {
  mayExposeLedgerTools,
  openLedgerChatTools,
  type LedgerChatSettings,
  type LedgerChatTarget,
  type LedgerChatToolsSession,
} from '../canopy-tools/ledger-tools-runtime';
import { canopyMemoryPromptNudge } from '../lib/canopy-memory-setting';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import {
  emptyCursorCapabilityProjection,
  expandLeadingCursorCommand,
  type CursorCapabilityProjection,
} from '@canopy/desktop-shared/lib/cursor-capabilities';
import { materializeCursorCapabilityRoot } from '@canopy/desktop-shared/node/cursor/capability-root';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { requestChatTombstones } from '../plugins/request-chat-tombstones';
import { resolvePlugins } from '../plugins/plugin-resolver';
import {
  discoverInheritedCursorCapabilities,
  emptyInheritedCursorCapabilities,
} from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import { resolveInheritedCursorRoots } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import { inheritedClaudePluginRefs } from '@canopy/desktop-shared/node/cursor/inherited-cursor-plugins';
import { readClaudeEnabledPlugins } from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import { loadMarketplacesCacheOnly } from '../plugins/plugin-service';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import { verifyCursorVersion } from '../cursor/approval-check';
import type { CursorProviderProcess } from '@canopy/desktop-shared/node/cursor/runtime-process';
import { assertAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { getWorktreeDataDir } from '../lib/paths';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { getCursorRuntimeTargetForHost } from '@canopy/desktop-shared/node/cursor/runtime-metadata';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  isTrustedCursorShowVisualInvocation,
  openTurnLedger,
  type TurnVisualLedger,
} from '../services/visual-tool-identity';
import {
  buildSessionKey,
  drainChatSessionEvents,
} from '@canopy/core-runtime/node/agent/session';
import { registerSession } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { observeRoutedTurnBinding } from '@canopy/desktop-shared/node/agent/session/session-event-router';
import { createOwnedTurnState } from '@canopy/desktop-shared/node/agent/session/owned-turn-state';

let lastInheritedFingerprint: string | undefined;

function isAppAdvisorToolKey(key: string): key is AppAdvisorToolKey {
  return Object.prototype.hasOwnProperty.call(APP_ADVISOR_TOOL_REGISTRY, key);
}

function isPipelineEditorToolKey(key: string): key is PipelineEditorToolKey {
  return Object.prototype.hasOwnProperty.call(
    PIPELINE_EDITOR_TOOL_REGISTRY,
    key,
  );
}

function isCanopyInjectedToolKey(key: string): key is CanopyInjectedToolKey {
  return Object.prototype.hasOwnProperty.call(
    CANOPY_INJECTED_TOOL_REGISTRY,
    key,
  );
}

const PRE_TURN_DISCOVERY_WAIT_MS = 10_000;

let preTurnDiscoveryAttempted = false;

function waitForAbortOrTimeout(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

export class CursorProvider implements AgentProvider {
  createSession(
    opts: AgentSessionOptions,
    onEvent: (data: unknown) => void | Promise<void>,
    interfacePort: AgentInterfacePort,
  ): AgentSession {
    assertAgentWorkerContext('CursorProvider.createSession');
    const key = buildSessionKey(opts.projectId, opts.worktreeId, opts.chatId);
    const lifecycleScope = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
    };
    const lifecycleProducer = getTurnLifecycleProducer(
      'cursor',
      lifecycleScope,
    );
    const turnState = createOwnedTurnState(key, () => session);
    const lifetime = new AbortController();
    let active: { abort: AbortController; done: Promise<void> } | undefined;
    let finishing: AbortController | undefined;
    let output: CursorEventBuffer | undefined;
    let managedDelegation: ManagedDelegationSession | undefined;
    let currentTurn: string | undefined;
    let sessionId =
      opts.assistantMode === 'pipeline-editor' ? undefined : opts.sdkSessionId;
    let awaitingUser = false;
    let lifecycleProducerReleased = false;
    const forkContext = createCursorForkContext(opts);
    let selectedModel = opts.model;
    let thinkingLevel: ThinkingLevel | undefined = opts.thinkingLevel;
    let approvalMode: ApprovalMode = opts.approvalMode ?? 'ask';
    let planMode = opts.planMode === true;
    const announcedNotices = new Set<string>();
    let rtkEnabled = opts.rtkEnabled !== false;
    let approval: ApprovalSessionHandle | undefined;
    const sessionRules = opts.sessionApprovalRules ?? [];
    lifetime.signal.addEventListener('abort', () => active?.abort.abort(), {
      once: true,
    });
    const ledgerTarget: LedgerChatTarget = {
      projectId: opts.projectId,
      worktreeId: opts.worktreeId,
      chatId: opts.chatId,
      ...(opts.assistantMode ? { assistantMode: opts.assistantMode } : {}),
    };
    const ledger: { decided: boolean; tools: LedgerChatToolsSession | null } = {
      decided: false,
      tools: null,
    };
    let ledgerSettings: LedgerChatSettings = {
      model: selectedModel ?? null,
      thinkingEffort: null,
      planMode,
    };
    lifetime.signal.addEventListener(
      'abort',
      () => {
        ledger.tools?.dispose();
        ledger.tools = null;
      },
      { once: true },
    );

    function emit(
      data: Record<string, unknown>,
      userMessageId?: string,
    ): void | Promise<void> {
      if (
        awaitingUser &&
        data.type !== 'result' &&
        data.type !== 'error' &&
        currentTurn
      ) {
        awaitingUser = false;
        lifecycleProducer.sessionState({
          ...(sessionId ? { providerSessionId: sessionId } : {}),
          state: 'running',
          source: 'provider',
          observedDuringTurnId: currentTurn,
        });
      }
      const event = {
        ...data,
        provider: 'cursor',
        ...(userMessageId
          ? { canopy_turn_user_message_id: userMessageId }
          : {}),
      };
      managedDelegation?.observe(event, userMessageId);
      turnState.recordSessionEvent(event);
      if (output && data.type !== 'result' && data.type !== 'error')
        return output.push(event);
      return onEvent(event);
    }

    async function run(
      text: string,
      abort: AbortController,
      visualLedger: TurnVisualLedger,
      sendOptions?: AgentSessionSendOptions,
      suggestions?: AcpChatTurnSuggestions,
    ): Promise<Record<string, unknown>> {
      const userMessageId = sendOptions?.userMessageId;
      const startedInPlanMode = planMode;
      const previews = cursorPreviewResults();
      let appRouteAvailable = false;
      const hostTurnId = currentTurn;
      if (!managedDelegation && managedDelegationEnabled(opts)) {
        const { createManagedDelegationSession } =
          await import('./delegation/service');
        const created = await createManagedDelegationSession({
          harness: 'cursor',
          sessionKey: key,
          interfacePort,
          currentTurn: () => currentTurn,
          currentOptions: () => ({
            ...opts,
            model: selectedModel,
            selectedModel,
            thinkingLevel,
            approvalMode,
            planMode,
            sessionApprovalRules: sessionRules,
          }),
          onTranscript: (delegation, options) => {
            void Promise.resolve(
              emit(
                {
                  type: 'canopy_delegation',
                  delegation,
                  ...(options?.replay ? { canopy_replay: true } : {}),
                },
                delegation.parentTurnId,
              ),
            ).catch((error: unknown) =>
              logMainProcessWarn(
                '[cursor-session] Delegation transcript delivery failed',
                error,
              ),
            );
          },
        });
        if (lifetime.signal.aborted) created.detach();
        else managedDelegation = created;
      }
      const turnModel = selectedModel;
      let turnThinkingLevel: ThinkingLevel | undefined;
      if (thinkingLevel !== undefined && turnModel !== undefined) {
        if (
          !preTurnDiscoveryAttempted &&
          !getCursorModelEntries().some(
            (entry) =>
              entry.id === turnModel &&
              entry.supportedThinkingLevels !== undefined,
          )
        ) {
          preTurnDiscoveryAttempted = true;
          const { listCursorModels } = await import('../cursor/models');
          const { CursorModelAuthenticationError } =
            await import('../cursor/model-discovery-error');
          const discovery = listCursorModels().then(
            (models) => {
              initCursorModels(models);
              broadcastModelRegistryUpdated();
            },
            (error: unknown) => {
              if (error instanceof CursorModelAuthenticationError) {
                initCursorModels([]);
                broadcastModelRegistryUpdated();
              }
            },
          );
          await Promise.race([
            discovery,
            waitForAbortOrTimeout(PRE_TURN_DISCOVERY_WAIT_MS, abort.signal),
          ]);
        }
        const supported = getEffectiveSupportedThinkingLevelsForModel(
          turnModel,
          false,
          'cursor',
          'cursor',
        );
        if (supported.length > 0)
          turnThinkingLevel = clampThinkingLevelToDeclared(
            thinkingLevel,
            supported,
          );
      }
      ledgerSettings = {
        model: turnModel ?? null,
        thinkingEffort: turnThinkingLevel ?? null,
        planMode,
      };
      const proxy = getMcpHttpProxyService();
      let routeRegistered = false;
      const emitTurn = (
        event: Record<string, unknown>,
      ): void | Promise<void> => {
        return emit(previews.project(event), userMessageId);
      };
      try {
        await emitTurn({ type: 'canopy_cursor_usage', usage: null });
        if (!getCursorRuntimeTargetForHost())
          throw new Error('Cursor chat is not available on this device.');
        const rawModelId = getRawCursorModelId(turnModel ?? '');
        if (!rawModelId || opts.aiCreditsRouting?.active)
          throw new Error(
            'Choose a Cursor model to use Cursor account billing.',
          );
        const assistantMode = opts.assistantMode ?? 'default';
        const serverMode: CursorCanopyServerMode =
          assistantMode === 'app-advisor' && opts.appAdvisorRuntime
            ? 'app-advisor'
            : assistantMode === 'pipeline-editor' && opts.pipelineEditorRuntime
              ? 'pipeline-editor'
              : 'default';
        const chatTurn = serverMode !== 'pipeline-editor';
        if (assistantMode !== 'default' && serverMode === 'default')
          throw new Error(
            'Cursor is not available for this assistant surface.',
          );
        const appAdvisorRuntime =
          serverMode === 'app-advisor' ? opts.appAdvisorRuntime : undefined;
        const cowork = isCoworkWorkspace(opts.projectId);
        const toolSurface: CursorCanopyToolSurface = cowork
          ? 'cursor-acp-standalone'
          : 'cursor-acp';
        const preferences = await readPreferencesFile();
        if (!preferences.cursorEnabled)
          throw new Error('Connect Cursor in Settings to start chatting.');
        const profileId = createHash('sha256')
          .update(JSON.stringify([key, opts.cwd]))
          .digest('hex');
        const profileTarget = (opts.projectId === STANDALONE_CHAT_PROJECT_ID
          ? resolveWorktreeTargetIds(opts.projectId, opts.worktreeId)
          : null) ?? { projectId: opts.projectId, worktreeId: opts.worktreeId };
        const { directory: profile, confirmResume } =
          await prepareCursorProfileDirectory(
            getWorktreeDataDir(
              profileTarget.projectId,
              profileTarget.worktreeId,
            ),
            profileId,
            opts.cwd,
            { sessionId },
          );
        const chatHome = join(profile, 'home');
        const managed = await getManagedCursorRuntime(
          abort.signal,
          {
            runtime: 'agent',
            workspaceId: opts.projectId,
          },
          { homeOverlay: chatHome },
        );
        const { launch, target } = managed;
        const env = {
          ...managed.env,
          NO_OPEN_BROWSER: '1',
        };
        const hookRuntime = join(dirname(launch.command), target.hookRuntime);
        const providerProcess: CursorProviderProcess =
          cursorProcessForWorkerRun('CursorSession.run');
        await verifyCursorVersion(providerProcess, launch, env, abort.signal);
        abort.signal.throwIfAborted();
        let isContinuation = false;
        const currentApproval = interfacePort.broker.createApprovalSession({
          isContinuation: () => isContinuation,
          sessionKey: key,
          getTurnUserMessageId: () => userMessageId,
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
          chatTurn,
          provider: 'cursor',
          workspaceRoot: opts.cwd,
          mode: approvalMode,
          sessionRules,
          promptTimeoutMs: 60_000,
        });
        approval = currentApproval;
        const rtk = cursorTurnRtk();
        const pluginContext = await resolveEffectiveChatPluginContext(
          opts.pluginSelections,
          opts,
          requestChatTombstones(opts.applyGlobalPluginDefaults),
          'cursor',
        );
        const cursorLimitNotices: string[] = [];
        const inheritedRoots = resolveInheritedCursorRoots();
        let inherited = emptyInheritedCursorCapabilities();
        try {
          inherited = await discoverInheritedCursorCapabilities(inheritedRoots);
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(
            '[cursor-inherited-capabilities] discovery failed:',
            error,
          );
        }
        for (const entry of inherited.skipped) {
          // eslint-disable-next-line no-console
          console.warn(
            '[cursor-inherited-capabilities]',
            `${entry.label}: ${entry.reason}`,
          );
        }
        if (inherited.skipped.length > 0)
          cursorLimitNotices.push(
            `Some of your Cursor skills or commands could not be loaded: ${inherited.skipped
              .map((entry) => entry.label)
              .join(', ')}.`,
          );
        if (inherited.fingerprint !== lastInheritedFingerprint) {
          lastInheritedFingerprint = inherited.fingerprint;
          refreshInvocableInventoryAfterMutation(
            'cursor-inherited-capabilities',
          );
        }
        const marketplaces = await loadMarketplacesCacheOnly()
          .then((result) =>
            result.success && result.data ? result.data.marketplaces : [],
          )
          .catch(() => []);
        const enabled = await readClaudeEnabledPlugins(
          inheritedRoots.claudeConfigDir,
          opts.cwd,
        );
        const inheritedPluginRefs = enabled?.size
          ? inheritedClaudePluginRefs(
              marketplaces,
              pluginContext.selections,
              pluginContext.chatTombstones,
              enabled,
              (await readInstalledItemPolicy(pluginContext.preferences))
                .disabledPluginRefs,
            )
          : [];
        const selections = pluginContext.selections;
        const hasInherited =
          inherited.skills.length > 0 ||
          inherited.commands.length > 0 ||
          inheritedPluginRefs.length > 0;
        let resolvedMcpServers: Record<string, unknown> = {};
        let cursorCapabilities: CursorCapabilityProjection =
          emptyCursorCapabilityProjection();
        let resolutionFailure: string | undefined;
        if (
          hasAnySelections(selections) ||
          hasInherited ||
          opts.packageOverlay
        ) {
          try {
            const resolved = await resolvePlugins(
              selections,
              opts.projectId,
              opts.worktreeId,
              opts.chatId,
              {
                purpose: 'cursor-session',
                installExternalPlugins: true,
                enableHttpMcpProxy: true,
                mcpHttpProxyService: proxy,
                sessionId: key,
                inheritedCursorCapabilities: inherited,
                ...(inheritedPluginRefs.length > 0
                  ? { inheritedPluginRefs }
                  : {}),
                ...(opts.packageOverlay
                  ? { packageOverlay: opts.packageOverlay }
                  : {}),
                ...unattendedPluginOptions(opts),
                ...(pluginContext.preferences
                  ? { preferences: pluginContext.preferences }
                  : {}),
              },
            );
            resolvedMcpServers = resolved.mcpServers;
            cursorLimitNotices.push(...resolved.cursorNotices);
            cursorCapabilities = resolved.cursorCapabilities;
            for (const warning of resolved.warnings) {
              // eslint-disable-next-line no-console
              console.warn('[cursor-plugin-resolver]', warning);
            }
          } catch (error) {
            resolutionFailure = `Selected plugins and MCP servers could not be resolved for this turn: ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }
        abort.signal.throwIfAborted();
        const invocableLabels = new Map<string, string>();
        const root = await materializeCursorCapabilityRoot(
          chatHome,
          cursorCapabilities,
        );
        cursorLimitNotices.push(...root.warnings);
        for (const warning of root.warnings) {
          // eslint-disable-next-line no-console
          console.warn('[cursor-capability-root]', warning);
        }
        for (const skill of cursorCapabilities.skills)
          if (root.skillIds.includes(skill.id) && skill.userInvocable !== false)
            invocableLabels.set(skill.id, skill.label);
        for (const command of cursorCapabilities.commands)
          if (root.commandIds.includes(command.id))
            invocableLabels.set(command.id, command.label);
        const unannounced = (notices: readonly string[]): string[] => {
          const fresh = notices.filter((note) => !announcedNotices.has(note));
          for (const note of fresh) announcedNotices.add(note);
          return fresh;
        };
        let advertised: string[] | undefined;
        let announceLater: ((text: string) => void) | undefined;
        const reportUnloaded = (): void => {
          if (!advertised || !announceLater) return;
          const names = new Set(advertised);
          const missing = Array.from(invocableLabels)
            .filter(([id]) => !names.has(id))
            .filter(([id]) => unannounced([`unloaded:${id}`]).length > 0)
            .map(([id, label]) => `${label} (/${id})`);
          if (missing.length === 0) return;
          announceLater(`Cursor did not load: ${missing.join(', ')}.\n\n`);
        };
        const promptText = expandLeadingCursorCommand(
          text,
          cursorCapabilities.commands.filter((command) =>
            invocableLabels.has(command.id),
          ),
        );
        const accountGeneration = getCursorAccountGeneration();
        let signInObservation: number | undefined;
        const offerSuggestions =
          suggestions !== undefined && (await suggestions.advertise());
        const outcome = await runCursorTurn(
          {
            cwd: opts.cwd,
            text:
              managedDelegation?.applyPolicyGuidance(promptText) ?? promptText,
            launch,
            providerProcess,
            env,
            hookRuntime,
            profileDir: profile,
            rawModelId,
            ...(turnModel ? { model: turnModel } : {}),
            ...(turnThinkingLevel !== undefined
              ? { thinkingLevel: turnThinkingLevel }
              : {}),
            ...(sessionId ? { sessionId } : {}),
            requireExistingSession: Boolean(confirmResume),
            resumeInterruptedChat: sendOptions?.userInitiatedTurn === true,
            signal: abort.signal,
          },
          {
            clientName: 'canopy-cursor-chat',
            onContinuation: () => {
              isContinuation = true;
              suggestions?.freeze();
            },
            onAuthenticate: () => {
              signInObservation = beginCursorSignInObservation();
            },
            ...(offerSuggestions && suggestions
              ? {
                  onPromptSuggestions: (update): void => {
                    if (
                      abort.signal.aborted ||
                      lifetime.signal.aborted ||
                      !turnState.ownsKeyResources()
                    )
                      return;
                    suggestions.offer(update);
                  },
                }
              : {}),
            async allowsNativeLintPaths(paths) {
              const policyKey = currentApproval.policyContextKey?.();
              if (policyKey === undefined) return false;
              for (const path of paths) {
                const read = approvalCheckForClaudeTool(
                  'Read',
                  { file_path: path },
                  opts.cwd,
                );
                if (
                  read.check.kind !== 'tool' ||
                  !read.check.readPath ||
                  (await currentApproval.evaluate?.(read.check)) !== 'allow'
                )
                  return false;
              }
              return currentApproval.policyContextKey?.() === policyKey;
            },
            planMode,
            onToolInvocation: (invocation): void => {
              previews.observe(
                invocation,
                serverMode === 'default' && appRouteAvailable
                  ? toolSurface
                  : undefined,
              );
              if (
                isTrustedCursorShowVisualInvocation(invocation, {
                  serverMode,
                  appToolsReachedCli: appRouteAvailable,
                  toolSurface,
                })
              )
                visualLedger.record(invocation.toolUseId);
              else visualLedger.forget(invocation.toolUseId);
            },
            authorizeNative: (payload, context) =>
              authorizeCursorTool(payload, {
                cwd: opts.cwd,
                approval: currentApproval,
                planMode,
                signal: context.signal,
              }),
            authorizeMcp: (call, context) =>
              authorizeCursorMcpTool(call, {
                approval: currentApproval,
                toolCallId: context.toolCallId,
                cwd: opts.cwd,
                planMode,
                mode: serverMode,
                toolSurface,
                managedToolNames: managedDelegation?.tools.map(
                  (tool) => tool.name,
                ),
                signal: context.signal,
              }),
            prepareMcp: async (
              capabilities,
              gates: CursorTurnGates,
            ): Promise<CursorTurnMcpSetup> => {
              recordCursorMcpCapabilities(capabilities);
              let canopy: {
                mainUrl: string;
                uiUrl: string;
                authToken: string;
              } | null = null;
              if (capabilities?.http === true) {
                if (!ledger.decided && serverMode === 'default') {
                  ledger.decided = true;
                  ledger.tools =
                    !isCoworkWorkspace(opts.projectId) &&
                    mayExposeLedgerTools(ledgerTarget)
                      ? await openLedgerChatTools({
                          target: ledgerTarget,
                          harness: 'cursor',
                          readSettings: () => ledgerSettings,
                          ...(opts.selectedRepoId
                            ? { selectedRepoId: opts.selectedRepoId }
                            : {}),
                        })
                      : null;
                  if (lifetime.signal.aborted) {
                    ledger.tools?.dispose();
                    ledger.tools = null;
                  }
                }
                const authToken = randomBytes(32).toString('base64url');
                await proxy.registerCanopyWorktreeSessionRoute({
                  turnSignal: gates.signal,
                  sessionKey: key,
                  projectId: opts.projectId,
                  worktreeId: opts.worktreeId,
                  chatId: opts.chatId,
                  chatTurn,
                  ...artifactRepublishRuntimeFields(opts),
                  interfaceTools: opts.interfaceTools ?? [],
                  assistantMode,
                  ...(appAdvisorRuntime
                    ? { appAdvisorRuntime }
                    : serverMode === 'pipeline-editor'
                      ? { pipelineEditorRuntime: opts.pipelineEditorRuntime }
                      : { toolSurface }),
                  cwd: opts.cwd,
                  ...(opts.selectedRepoId
                    ? { repoId: opts.selectedRepoId }
                    : {}),
                  sdkSessionId: sessionId ?? key,
                  providerType: 'cursor',
                  ...(serverMode === 'default' &&
                  opts.executionContext === undefined
                    ? {
                        secretRequests: true,
                        getApprovalMode: (): ApprovalMode => approvalMode,
                      }
                    : {}),
                  pluginSelections: pluginContext.selections,
                  deferredToolsAllowed: false,
                  authToken,
                  createdAt: Date.now(),
                  hookHandler: () => undefined,
                  ...(managedDelegation
                    ? {
                        managedDelegation: {
                          tools: managedDelegation.mcpTools,
                          invoke: async (
                            name,
                            input,
                            transport,
                          ): Promise<{ text: string; isError: boolean }> => {
                            const managed = managedDelegation;
                            if (
                              !managed ||
                              !transport?.requestId ||
                              gates.signal.aborted ||
                              !hostTurnId ||
                              currentTurn !== hostTurnId
                            )
                              return {
                                text: 'The owning Cursor turn is unavailable.',
                                isError: true,
                              };
                            const call = {
                              server:
                                cursorCanopyMcpServerNames(serverMode).main,
                              tool: name,
                              args: input,
                            };
                            const identity = gates.pluginCallIdentity(
                              call.server,
                              name,
                              input,
                            );
                            const acpApproved =
                              gates.consumeAllowance(identity);
                            const decision = acpApproved
                              ? { decision: 'allow' as const }
                              : await authorizeCursorMcpTool(call, {
                                  approval: currentApproval,
                                  cwd: opts.cwd,
                                  toolCallId: transport.requestId,
                                  planMode,
                                  signal: gates.signal,
                                  managedToolNames:
                                    managedDelegation?.tools.map(
                                      (tool) => tool.name,
                                    ),
                                });
                            if (!acpApproved)
                              gates.recordGateDecision(
                                identity,
                                decision.decision,
                              );
                            if (decision.stopTurn) gates.abort();
                            if (
                              gates.signal.aborted ||
                              decision.decision !== 'allow'
                            )
                              return {
                                text: `${name} was denied.`,
                                isError: true,
                              };
                            const result = await managed.parent.invokeCursor(
                              name,
                              input,
                              {
                                callId: transport.requestId,
                                turnId: hostTurnId,
                              },
                            );
                            return {
                              text: JSON.stringify(result),
                              isError: !result.ok,
                            };
                          },
                        },
                      }
                    : {}),
                  codeGraphToolsAdvertised: false,
                  ...(ledger.tools ? { ledgerTools: ledger.tools } : {}),
                  ...(opts.model ? { model: opts.model } : {}),
                  onAwaitingUser: (): void => {
                    turnState.markTurnAwaitingUser();
                    awaitingUser = true;
                    if (hostTurnId)
                      lifecycleProducer.sessionState({
                        ...(sessionId ? { providerSessionId: sessionId } : {}),
                        state: 'requires_action',
                        source: 'provider',
                        observedDuringTurnId: hostTurnId,
                      });
                  },
                  autoArchiveAvailable: true,
                  authorizeToolCall: async (
                    toolKey,
                    args,
                    callContext,
                  ): Promise<boolean> => {
                    if (gates.signal.aborted) return false;
                    const names = cursorCanopyMcpServerNames(serverMode);
                    const server =
                      toolKey === 'ask_user_question' ||
                      toolKey === 'request_secrets'
                        ? names.ui
                        : names.main;
                    const tool =
                      serverMode === 'app-advisor'
                        ? isAppAdvisorToolKey(toolKey)
                          ? APP_ADVISOR_TOOL_REGISTRY[toolKey].displayName
                          : undefined
                        : serverMode === 'pipeline-editor'
                          ? isPipelineEditorToolKey(toolKey)
                            ? PIPELINE_EDITOR_TOOL_REGISTRY[toolKey].displayName
                            : undefined
                          : isCanopyInjectedToolKey(toolKey)
                            ? CANOPY_INJECTED_TOOL_REGISTRY[toolKey].displayName
                            : undefined;
                    if (tool === undefined) return false;
                    const identity =
                      serverMode === 'app-advisor' ||
                      serverMode === 'pipeline-editor'
                        ? toolKey === 'ask_user_question'
                          ? gates.appToolCallIdentity('ask_user_question', args)
                          : gates.pluginCallIdentity(server, tool, args)
                        : isCanopyInjectedToolKey(toolKey)
                          ? gates.appToolCallIdentity(toolKey, args)
                          : undefined;
                    if (identity === undefined) return false;
                    if (gates.consumeAllowance(identity)) return true;
                    const decision = await authorizeCursorMcpTool(
                      { server, tool, args },
                      {
                        approval: currentApproval,
                        toolCallId:
                          callContext?.requestId ??
                          `app-tool-${randomBytes(6).toString('hex')}`,
                        cwd: opts.cwd,
                        planMode,
                        mode: serverMode,
                        toolSurface,
                        signal: gates.signal,
                      },
                    );
                    if (decision.stopTurn) gates.abort();
                    gates.recordGateDecision(identity, decision.decision);
                    return (
                      !gates.signal.aborted && decision.decision === 'allow'
                    );
                  },
                });
                routeRegistered = true;
                canopy = {
                  mainUrl: proxy.getCanopyWorktreeMcpUrl(key),
                  uiUrl: proxy.getCanopyWorktreeUiMcpUrl(key),
                  authToken,
                };
              } else {
                cursorLimitNotices.push(
                  "Cursor did not advertise HTTP MCP support, so the app's own tools are unavailable in this session.",
                );
              }
              const built = await buildCursorMcpServers({
                canopy,
                mode: serverMode,
                resolvedMcpServers,
                capabilities,
                resolveExecutable: (command, base) =>
                  resolveMcpExecutable(
                    command,
                    managed.env.PATH,
                    base ?? opts.cwd,
                    opts.cwd,
                  ),
              });
              const mcpServers = built.servers;
              const serverNames = cursorCanopyMcpServerNames(serverMode);
              const appToolsAvailable = mcpServers.some(
                (server) => server.name === serverNames.main,
              );
              appRouteAvailable = appToolsAvailable;
              const serverNameByProxyUrl = new Map<string, string>();
              for (const server of mcpServers)
                if (
                  'url' in server &&
                  server.name !== serverNames.main &&
                  server.name !== serverNames.ui
                )
                  serverNameByProxyUrl.set(server.url, server.name);
              proxy.setSessionToolCallGate(
                key,
                async (call): Promise<boolean> => {
                  if (gates.signal.aborted) return false;
                  const server = serverNameByProxyUrl.get(call.proxyUrl);
                  if (!server) return false;
                  const identity = gates.pluginCallIdentity(
                    server,
                    call.tool,
                    call.args,
                  );
                  if (gates.consumeAllowance(identity, call.mayHaveDispatched))
                    return true;
                  const decision = await authorizeCursorMcpTool(
                    { server, tool: call.tool, args: call.args },
                    {
                      approval: currentApproval,
                      toolCallId:
                        call.requestId ??
                        `plugin-tool-${randomBytes(6).toString('hex')}`,
                      cwd: opts.cwd,
                      planMode,
                      mode: serverMode,
                      signal: gates.signal,
                    },
                  );
                  if (decision.stopTurn) gates.abort();
                  gates.recordGateDecision(
                    identity,
                    decision.decision,
                    call.mayHaveDispatched,
                  );
                  return decision.decision === 'allow';
                },
              );
              const pluginServerNames = mcpServers
                .map((server) => server.name)
                .filter(
                  (name) =>
                    name !== serverNames.main && name !== serverNames.ui,
                );
              return {
                observesHttpDispatch: (url: string): boolean =>
                  url === canopy?.mainUrl ||
                  url === canopy?.uiUrl ||
                  proxy.isSessionProxyUrl(key, url),
                hasPendingHttpRequests: () =>
                  proxy.hasPendingSessionPosts(key) ||
                  proxy.hasUnconfirmedSessionPost(key),
                servers: mcpServers,
                notes: built.notes,
                notices: [...cursorLimitNotices, ...built.warnings],
                appToolsAvailable,
                pluginServerNames,
              };
            },
            beforePrompt: async ({
              sessionId: activeSessionId,
              contextLost,
              mcp,
              announce,
            }): Promise<{
              instructions: string;
              inheritedContext?: string;
            }> => {
              await confirmResume?.();
              sessionId = activeSessionId;
              if (contextLost) {
                announce(
                  'Earlier Cursor context could not be restored, so this turn starts a new Cursor session.\n\n',
                );
              }
              if (resolutionFailure) announce(`${resolutionFailure}\n\n`);
              announceLater = announce;
              reportUnloaded();
              const limitNotices = unannounced(mcp.notices);
              if (limitNotices.length > 0)
                announce(
                  `Some selections are not available in Cursor chats:\n- ${limitNotices.join('\n- ')}\n\n`,
                );
              const serverNotes = unannounced(mcp.notes);
              if (serverNotes.length > 0)
                announce(
                  `MCP server notes:\n- ${serverNotes.join('\n- ')}\n\n`,
                );
              const serverNames = cursorCanopyMcpServerNames(serverMode);
              const ledgerTools =
                serverMode === 'default' && mcp.appToolsAvailable
                  ? ledger.tools
                  : null;
              const ledgerHint = ledgerTools
                ? await ledgerTools.assignmentHint()
                : undefined;
              const memoryPolicy = await resolveLocalMemoryPolicy(opts);
              const appToolSteering = mcp.appToolsAvailable
                ? serverMode === 'default'
                  ? [
                      cowork
                        ? buildCoworkInjectedToolPrompt(
                            'cursor',
                            chatVisualsPromptEligible('cursor', 'cowork'),
                          )
                        : buildWorktreeInjectedToolPrompt(
                            'cursor',
                            false,
                            false,
                            chatVisualsPromptEligible('cursor', 'worktree'),
                          ),
                      ledgerTools?.systemPrompt(),
                      await canopyMemoryPromptNudge(
                        preferences.localMemoryEnabled === true,
                        memoryPolicy.kind === 'scoped' &&
                          memoryPolicy.privateMemory,
                      ),
                    ]
                      .filter(Boolean)
                      .join('\n\n')
                  : serverMode === 'pipeline-editor'
                    ? `Pipeline Assistant tools are available on the ${serverNames.main} MCP server and AskUserQuestion on ${serverNames.ui}. Deferred capability loading is unavailable.`
                    : `In this Cursor chat the Orchestrator tools are MCP tools titled "${serverNames.main}: <Name>" (for example "${serverNames.main}: GetCurrentUiState") and "${serverNames.ui}: AskUserQuestion". SearchDeferredTools and LoadDeferredTools are unavailable here; work with the tools already listed.`
                : undefined;
              const pluginServerSteering =
                mcp.pluginServerNames.length > 0
                  ? ` and the ${mcp.pluginServerNames.join(', ')} MCP ${mcp.pluginServerNames.length === 1 ? 'server' : 'servers'}`
                  : '';
              const capabilitySteering =
                root.skillIds.length > 0 || root.commandIds.length > 0
                  ? ' Selected skills and slash commands are loaded by Cursor itself.'
                  : '';
              const instructions = [
                opts.systemPromptAppend,
                mcp.appToolsAvailable
                  ? managedDelegation?.systemPromptGuidance
                  : undefined,
                appToolSteering,
                planMode ? CURSOR_PLAN_MODE_STEERING : undefined,
                planMode && ledgerTools
                  ? buildLedgerPlanModeInstruction('cursor')
                  : undefined,
                mcp.appToolsAvailable
                  ? `This local Cursor chat supports native Read, Grep, Glob, List, ReadLints (zero files means no lint coverage), Write, Delete, Shell, Fetch, WebFetch, and WebSearch, plus the MCP tools on the ${serverNames.main} and ${serverNames.ui} servers${pluginServerSteering}; call them directly when they fit the task.${capabilitySteering} Native Cursor subagents are unavailable.${managedDelegation ? ' Use the supplied managed delegation tools for delegated tasks.' : ''} Do not work around a denied operation.`
                  : mcp.pluginServerNames.length > 0
                    ? `This local Cursor chat supports native Read, Grep, Glob, List, ReadLints (zero files means no lint coverage), Write, Delete, Shell, Fetch, WebFetch, and WebSearch, plus the MCP tools on the ${mcp.pluginServerNames.join(', ')} MCP ${mcp.pluginServerNames.length === 1 ? 'server' : 'servers'}.${capabilitySteering} The app's own tools and subagents are unavailable. Do not work around a denied operation.`
                    : `This local Cursor chat supports native Read, Grep, Glob, List, ReadLints (zero files means no lint coverage), Write, Delete, Shell, Fetch, WebFetch, and WebSearch.${capabilitySteering} Other tools, plugins, MCP, and subagents are unavailable. Do not work around a denied operation.`,
                ledgerHint,
              ]
                .filter(Boolean)
                .join('\n\n');
              const inheritedContext = await forkContext.prompt(
                profile,
                activeSessionId,
                userMessageId,
              );
              if (inheritedContext)
                announce(
                  'Saved conversation context was copied to this independent session. Hidden Cursor state was not copied.\n\n',
                );
              return { instructions, inheritedContext };
            },
            emit: emitTurn,
            onUsage: (usage) =>
              emitTurn({ type: 'canopy_cursor_usage', usage }),
            onAvailableCommands: (names): void => {
              advertised = names;
              reportUnloaded();
            },
            rtk: () => (rtkEnabled ? rtk : undefined),
            onRevoked: () => {
              currentApproval.invalidatePending?.();
              currentApproval.dispose();
            },
            onSessionCleared: (): void => {
              sessionId = undefined;
            },
            cleanup: (): Promise<void> => {
              currentApproval.invalidatePending?.();
              currentApproval.dispose();
              if (turnState.ownsKeyResources()) {
                proxy.unregisterRoutesForSession(key);
                if (routeRegistered)
                  proxy.unregisterCanopyWorktreeSessionRoute(key);
              }
              return Promise.resolve();
            },
          },
        );
        sessionId = outcome.sessionId;
        if (outcome.loginRefused)
          await cursorLoginRefused(accountGeneration, signInObservation);
        if (outcome.inheritedContextDelivered && outcome.sessionId)
          await forkContext.delivered(profile, outcome.sessionId);
        const message =
          outcome.actionRequired === 'config'
            ? ((await cursorDataPolicyMessage(rawModelId, env, abort.signal)) ??
              outcome.message)
            : outcome.message;
        if (abort.signal.aborted)
          return {
            type: 'result',
            is_error: false,
            result: 'Turn cancelled',
            subtype: 'cancelled',
          };
        const proposedPlan =
          startedInPlanMode &&
          !outcome.isError &&
          !outcome.cancelled &&
          !outcome.integrityFailure &&
          outcome.stopReason === 'end_turn'
            ? extractProposedPlan(
                outcome.planResponseText ?? outcome.responseText,
              )
            : undefined;
        if (proposedPlan) {
          const event: PlanExitRequestEvent = {
            requestId: randomUUID(),
            projectId: opts.projectId,
            worktreeId: opts.worktreeId,
            chatId: opts.chatId,
            source: 'cursor',
            reviewMode: 'proposal',
            toolInput: {
              plan: proposedPlan,
              source: 'cursor',
              reviewMode: 'proposal',
            },
            ...(userMessageId ? { turnUserMessageId: userMessageId } : {}),
          };
          await commitPendingPlanExit(event);
          if (!abort.signal.aborted) {
            interfacePort.presentPlanExit(event);
            getAttentionTracker().mark({
              projectId: opts.projectId,
              worktreeId: opts.worktreeId,
              chatId: opts.chatId,
              state: 'needs_input',
              reason: 'plan_review',
              sourceId: 'plan-review',
            });
          }
        }
        return {
          type: 'result',
          is_error: outcome.isError,
          result:
            cursorSessionFailure(outcome, Boolean(confirmResume)) ?? message,
          ...(outcome.providerErrorDetails
            ? { canopy_provider_error_details: outcome.providerErrorDetails }
            : {}),
          ...(outcome.cancelled ? { subtype: 'cancelled' } : {}),
        };
      } catch (error) {
        return {
          type: 'result',
          is_error: !abort.signal.aborted,
          result: abort.signal.aborted
            ? 'Turn cancelled'
            : error instanceof Error
              ? error.message
              : 'Cursor chat failed.',
          ...(abort.signal.aborted ? { subtype: 'cancelled' } : {}),
        };
      } finally {
        approval?.dispose();
        approval = undefined;
        if (turnState.ownsKeyResources()) {
          proxy.unregisterRoutesForSession(key);
          if (routeRegistered) proxy.unregisterCanopyWorktreeSessionRoute(key);
        }
      }
    }

    const session: AgentSession = {
      sendMessage(text, sendOptions): void {
        if (lifetime.signal.aborted)
          throw new Error('Cursor session has ended.');
        if (active)
          throw new Error('Wait for the current Cursor turn to finish.');
        const abort = new AbortController();
        const lifecycleTurnId =
          sendOptions?.lifecycleExecutionId ??
          sendOptions?.userMessageId ??
          randomUUID();
        currentTurn = lifecycleTurnId;
        const startedAtMs = Date.now();
        const lifecycleBinding: TurnBinding = {
          turnId: lifecycleTurnId,
          origin: 'user',
          binding: sendOptions?.userMessageId ? 'bound' : 'unbound',
          submissionIds: [],
          userMessageIds: sendOptions?.userMessageId
            ? [sendOptions.userMessageId]
            : [],
          providerUserMessageUuids: [],
        };
        awaitingUser = false;
        lifecycleProducer.turnStarted({
          ...lifecycleBinding,
          ...(sessionId ? { providerSessionId: sessionId } : {}),
          phase: 'start',
          startedAtMs,
        });
        if (sendOptions?.userMessageId !== undefined)
          observeRoutedTurnBinding(
            lifecycleScope,
            session,
            [sendOptions.userMessageId],
            undefined,
            lifecycleTurnId,
          );
        lifecycleProducer.sessionState({
          ...(sessionId ? { providerSessionId: sessionId } : {}),
          state: 'running',
          source: 'provider',
          observedDuringTurnId: lifecycleTurnId,
        });
        const turnOutput = new CursorEventBuffer(async (event) => {
          await onEvent(event);
          await drainChatSessionEvents(
            opts.projectId,
            opts.worktreeId,
            opts.chatId,
          );
        });
        output = turnOutput;
        turnState.markTurnActive(sendOptions?.userMessageId);
        const visualLedger = openTurnLedger({
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        });
        const suggestions = acpChatTurnSuggestions(sendOptions, interfacePort, {
          projectId: opts.projectId,
          worktreeId: opts.worktreeId,
          chatId: opts.chatId,
        });
        const done = run(text, abort, visualLedger, sendOptions, suggestions)
          .finally(async () => {
            try {
              await turnOutput.flush();
              await drainChatSessionEvents(
                opts.projectId,
                opts.worktreeId,
                opts.chatId,
              );
            } finally {
              visualLedger.close();
            }
          })
          .catch((error: unknown) => ({
            type: 'result',
            is_error: true,
            result:
              error instanceof Error ? error.message : 'Cursor cleanup failed.',
          }))
          .then(async (result: Record<string, unknown>) => {
            finishing = abort;
            active = undefined;
            output = undefined;
            turnState.markTurnIdle();
            awaitingUser = false;
            const endedAtMs = Date.now();
            const outcome =
              abort.signal.aborted || result.subtype === 'cancelled'
                ? 'cancelled'
                : result.is_error === true
                  ? 'failed'
                  : 'completed';
            lifecycleProducer.turnEnded({
              ...lifecycleBinding,
              ...(sessionId ? { providerSessionId: sessionId } : {}),
              endedAtMs,
              outcome,
              ...(typeof result.result === 'string'
                ? { terminalReason: result.result }
                : {}),
              source: 'result',
            });
            lifecycleProducer.sessionState({
              ...(sessionId ? { providerSessionId: sessionId } : {}),
              state: 'idle',
              source: 'result-fallback',
              observedDuringTurnId: lifecycleTurnId,
            });
            await emit(
              result.is_error === true
                ? {
                    type: 'error',
                    error: result.result,
                    ...(typeof result.canopy_provider_error_details === 'string'
                      ? {
                          message_id: randomUUID(),
                          canopy_provider_error_details:
                            result.canopy_provider_error_details,
                        }
                      : {}),
                  }
                : result,
              sendOptions?.userMessageId,
            );
            const terminalDelivered = await drainChatSessionEvents(
              opts.projectId,
              opts.worktreeId,
              opts.chatId,
            ).then(
              () => true,
              () => false,
            );
            void suggestions
              ?.finish(
                terminalDelivered ? outcome : 'failed',
                () =>
                  !abort.signal.aborted &&
                  !lifetime.signal.aborted &&
                  currentTurn === lifecycleTurnId,
              )
              .finally(() => {
                if (finishing === abort) finishing = undefined;
              });
            if (!suggestions && finishing === abort) finishing = undefined;
          });
        active = { abort, done };
      },
      isDisposed: (): boolean => lifetime.signal.aborted,
      getProviderSessionId: (): string | undefined => sessionId,
      cancel: async (): Promise<void> => {
        const turn = active;
        turn?.abort.abort();
        if (!turn) finishing?.abort();
        managedDelegation?.retireTurn();
        await turn?.done;
      },
      destroy: async (): Promise<void> => {
        lifetime.abort();
        try {
          await session.cancel();
          managedDelegation?.detach();
        } finally {
          if (!lifecycleProducerReleased) {
            lifecycleProducerReleased = true;
            releaseTurnLifecycleProducer('cursor', lifecycleScope);
          }
        }
      },
      setManagedDelegationMode: (mode) => {
        opts.managedDelegationMode = mode;
        if (mode !== undefined) managedDelegation?.updatePolicy(mode);
        return Promise.resolve();
      },
      setPlanMode: (enabled): Promise<void> => {
        if (active)
          return Promise.reject(
            new Error('Stop Cursor before changing plan mode.'),
          );
        planMode = enabled;
        return Promise.resolve();
      },
      setApprovalMode: (mode): Promise<void> => {
        approvalMode = mode;
        approval?.setMode(mode);
        return Promise.resolve();
      },
      setRtkEnabled: (enabled): Promise<void> => {
        rtkEnabled = enabled;
        return Promise.resolve();
      },
      setThinkingLevel: (level): Promise<void> => {
        thinkingLevel = level;
        return Promise.resolve();
      },
      setModel: (model): Promise<void> => {
        if (!isCursorModel(model))
          return Promise.reject(new Error('Choose a Cursor model.'));
        selectedModel = model;
        return Promise.resolve();
      },
    };
    registerSession(
      key,
      session,
      lifetime,
      'cursor',
      opts.model,
      opts.assistantMode,
      opts.toolProfileHash,
      false,
      'cursor',
    );
    return session;
  }
}
import { readInstalledItemPolicy } from '../installed-items/installed-item-policy';
