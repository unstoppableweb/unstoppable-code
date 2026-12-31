import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import { isDirectChatTurn } from '@canopy/desktop-shared/lib/input-request-kind';
import { agentProcessIdleTimeoutMinutes } from '@canopy/desktop-shared/lib/agent-idle-timeout';
import { getChatQueueService } from '../services/chat-queue-service';
import type { ChatQueueRevivalLease } from '../services/chat-queue-service';
import {
  buildTrustedUserPromptEvent,
  retryableAcceptance,
} from '../lib/chat-trusted-user-prompt';
import {
  getOrCreateRoutedSession,
  getTurnRootAcceptance,
  isOwnedDelegationEvent,
} from '@canopy/core-runtime/node/agent/session';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { getAppManagedWorkflowAssistantHomeDir } from '../agent-runs/app-managed-turn-root';
import { SERVED_TURN_SURFACES } from '../agent-runs/served-turn-surfaces';
import { AgentRunClosedError } from '../agent-runs/staged-agent-run';
import type { ServedRunRouteState } from '../agent-runs/turn-route-registry';
import {
  beginChatTurnRun,
  deferredReloadEventNamespace,
  type ChatTurnRunHandle,
} from '../agent-runs/turn-runs';
import { chatTurnApprovalRevision } from '../agent-runs/turn-approval-revision';
import type { BrowserWindow } from 'electron';
import { mkdir } from 'node:fs/promises';
import {
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
  getModelSource,
  isWorkflowAssistantScopeId,
  requireProviderForModel,
  resolveProviderModelConfig,
  type AgentProviderType,
  type AgentTranscriptInjectedPrompt,
  type ChatModel,
  type ChatSendMessageRequest,
  isPipelineEditorTurnTarget,
} from '@canopy/desktop-shared/types';
import type { ModelHarness } from '@canopy/execution-engine/types/model-harnesses';
import {
  PIPELINE_EDITOR_TOOL_REGISTRY,
  withRequiredPipelineEditorSkill,
} from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { stableHash } from '@canopy/desktop-shared/lib/stable-hash';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { applyAgentSessionCodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import { validateId } from '../lib/validation';
import { buildSubmittedMessageText } from '../lib/chat-submitted-message';
import {
  getPipelineEditorHomeDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import { getWorkflowAttachmentStore } from './workflow-attachments';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowScopeTurn,
  WorkflowChatScopeAccessError,
  WorkflowTurnOwnerChangedError,
  type WorkflowTurnIdentity,
} from './workflow-scope-access';
import { WorkflowChatSendRefusedError } from './workflow-send-refusal';
import {
  assertPipelineEditorTurnCurrent,
  bindPipelineEditorTurn,
  runningPipelineEditorTurn,
} from './editor-turns';
import {
  resolveWorkflowAttachmentRefs,
  workflowAttachmentNotice,
} from './workflow-turn-attachments';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { assertTurnModelGatewayRoute } from '../lib/model-gateway-turn';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import {
  NoDispatchableModelError,
  requireLaneAwareDefaultSelection,
} from '../lib/default-model-lane-resolver';
import { resolveLaneSubstitutedProviderType } from '../lib/lane-substituted-provider';
import { scheduleChatSummary } from '../lib/worktree-chat-turn';
import {
  destroySession,
  getProviderTurnUserMessageId,
  getSession,
  restrictSessionApprovalRules,
  getSessionExecutionHarness,
  shouldRecreateSessionOnNextTurn,
  isSessionAccountProxyRouted,
  isSessionAiCreditsRouted,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import {
  isPersonWorkflowAssistantInput,
  noteWorkflowAssistantInput,
} from './turn-initiator';
import { sendToWindowDetailed } from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  getChatTurnAuditStatus,
  isRecord,
  isTerminalChatEventData,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { describeChatEventData } from '@canopy/desktop-shared/node/lib/chat-event-description';
import { resolveAgentModelRuntime } from '../agents/agent-model-runtime';
import { getResourceMonitorService } from '../resource-monitor';
import { readNativeHistoryReplayPrompt } from '../agents/transcript-fork-context';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import {
  createPipelineEditorToolRuntime,
  type PipelineEditorToolRuntimeSurfaces,
} from './runtime';
import { getPipelineEditorSystemPrompt } from './system-prompt';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import {
  forgetNativeConversationId,
  getChatStateService,
} from '../services/chat-state-service';
import { logMainProcessError } from '../lib/main-process-logging';
import { setLiveApprovalMode } from '../approvals/live-approval-modes';
import { resolveChatTurnApprovalAuthority } from '../lib/chat-turn-approval-authority';
import {
  readPersistedChatDispatchMetadata,
  type PersistedChatDispatchMetadata,
} from '../lib/chat-tabs-reader';

function sendPipelineEditorChatEvent(
  getMainWindow: () => BrowserWindow | null,
  projectId: string,
  worktreeId: string,
  chatId: string,
  data: unknown,
  context?: { providerType?: AgentProviderType; model?: ChatModel },
): void {
  const delivery = sendToWindowDetailed(
    getMainWindow(),
    IPC_CHANNELS.chatEvent,
    { projectId, worktreeId, chatId, data },
  );

  if (!delivery.delivered) {
    getExecutionObservabilityIngest().recordSessionDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'chat_event_undelivered',
      sessionKey: `${projectId}/${worktreeId}/${chatId}`,
      projectId,
      worktreeId,
      chatId,
      providerType: context?.providerType ?? 'unknown',
      ...(context?.model ? { model: context.model } : {}),
      eventType: describeChatEventData(data, { includePhaseEvents: true }),
      terminal: isTerminalChatEventData(data),
      sendFailureReason: delivery.reason,
    });
  }
}

const WORKFLOW_ASSISTANT_HARNESS_REFUSAL =
  'Workflow Assistant runs on Claude and Codex models only. Choose one of those models and send again.';

function isWorkflowAssistantHarness(harness: ModelHarness): boolean {
  return harness === 'claude' || harness === 'codex';
}

/**
 * The provider's working folder: a workflow assistant scope's own empty home
 * (phase 01e4), or the shared editor home.
 */
export async function resolvePipelineEditorCwd(
  worktreeId: string,
): Promise<string> {
  const home = getAppManagedWorkflowAssistantHomeDir({
    workspaceId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId,
  });
  if (home !== null) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    return home;
  }
  const cwd = getPipelineEditorHomeDir();
  await mkdir(cwd, { recursive: true });
  return cwd;
}

type DeferredToolsReloadMetadata = NonNullable<
  AgentTranscriptInjectedPrompt['deferredToolsReload']
>;

function buildDeferredToolsReloadMetadata(
  enabledResources: NonNullable<
    ChatSendMessageRequest['deferredToolsReloadEnabledResources']
  >,
): DeferredToolsReloadMetadata {
  return {
    enabledResources: enabledResources.map((resource) => ({
      ref: resource.ref,
      kind: resource.kind,
      name: resource.name,
      ...(resource.sourceLabel ? { sourceLabel: resource.sourceLabel } : {}),
    })),
  };
}

async function checkWorkflowSendAdmission<T>(
  check: () => Promise<T>,
): Promise<T> {
  try {
    return await check();
  } catch (error) {
    if (
      error instanceof WorkflowChatScopeAccessError ||
      error instanceof WorkflowTurnOwnerChangedError ||
      error instanceof NoDispatchableModelError ||
      error instanceof AgentModelSelectionError
    )
      throw new WorkflowChatSendRefusedError(error.message);
    throw error;
  }
}

export async function dispatchPipelineEditorChatMessage(
  request: ChatSendMessageRequest & { deferredToolsReloadRequestId?: string },
  options: {
    getMainWindow: () => BrowserWindow | null;
    toolSurfaces: PipelineEditorToolRuntimeSurfaces;
    /**
     * An automatic retry of the chat's failed turn: it acts for that turn's
     * owner and workflow, not the one selected when it runs (phase 01f3).
     */
    retryOfFailedTurn?: boolean;
    /** Called as the prompt is handed off; no later failure means "not sent". */
    onTurnAccepted?: () => void;
  },
): Promise<void> {
  if (!isPipelineEditorTurnTarget(request.projectId, request.worktreeId)) {
    throw new Error(
      'Pipeline Editor chat must use the pipeline-editor project with its legacy scope or a workflow assistant scope.',
    );
  }

  validateId(request.chatId, 'chatId');
  validateId(request.userMessageId, 'userMessageId');
  const editorChat = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  const turnIdentity = await checkWorkflowSendAdmission(
    async (): Promise<WorkflowTurnIdentity> => {
      await assertWorkflowChatScopeAccess(
        request.projectId,
        request.worktreeId,
      );
      // A resumed turn keeps the workflow and owner it started with.
      return bindPipelineEditorTurn(
        editorChat,
        request.userMessageId,
        request.deferredToolsReloadRequestId !== undefined
          ? 'resume'
          : options.retryOfFailedTurn === true
            ? 'retry'
            : 'new',
      );
    },
  );
  // Whether the turn this message roots is the person's decides whose its
  // edits are; the editor's save and schedule tools read it.
  noteWorkflowAssistantInput(
    request.chatId,
    request.userMessageId,
    isPersonWorkflowAssistantInput(request),
  );
  const resourceGuard =
    await getResourceMonitorService().reserveChatTurnStart();
  let editorTurnRun: ChatTurnRunHandle | undefined;
  // A served launch opens its observed turn before begin; until the turn is
  // accepted, a failure here completes it once.
  let observedTurnOpenBeforeSend = false;
  try {
    const deferredToolsReloadEnabledResources =
      request.deferredToolsReloadEnabledResources;
    const systemPromptAppend = getPipelineEditorSystemPrompt();
    const preferences = await readPreferencesFile();
    const defaultProviderSelection =
      request.model === undefined
        ? await checkWorkflowSendAdmission(
            (): ReturnType<typeof requireLaneAwareDefaultSelection> =>
              requireLaneAwareDefaultSelection(
                preferences,
                'chat',
                // Same id the session spawn resolves its environment for, so a
                // Canopy Environments provider credential is judged against the
                // environment this turn will really run in.
                { workspaceId: request.projectId },
                request.providerType,
                // Forced to this tab's provider, so it answers "what should THIS
                // turn run?" rather than "what is the user's default model?" —
                // `stampProjection` must be false or it writes
                // `lastProjectedDefaultModel`, the sole source of `isDefault: true`
                // in the Portal catalog. Every other forced-provider caller passes
                // false; this one was the outlier.
                false,
              ),
          )
        : undefined;
    const selectedModel = request.model ?? defaultProviderSelection?.model;
    if (!selectedModel) {
      throw new WorkflowChatSendRefusedError(
        'No dispatchable Pipeline Editor model is available.',
      );
    }
    // Lane resolution can return a native model from a DIFFERENT lane than the
    // forced `providerType` — see `resolveLaneSubstitutedProviderType`. Pinning
    // the request's provider over that model pairs (say) a Claude model with
    // the Codex harness and trips the guard below, which is the same dead end
    // `worktree-chat-turn.ts` reconciles.
    const laneSubstitutedProviderType = resolveLaneSubstitutedProviderType({
      explicitModel: request.model,
      requestedProviderType: request.providerType,
      selectedModel,
    });
    // An explicitly supplied `providerType` is otherwise AUTHORITATIVE on BOTH
    // branches, mirroring `worktree-chat-turn.ts`. Discarding it on the
    // lane-resolved branch silently dispatched a Pipeline Editor chat that
    // asked for `codex` as `claude`, which then tripped the harness guard.
    const selectedProviderType =
      laneSubstitutedProviderType ??
      request.providerType ??
      requireProviderForModel(selectedModel);
    // Keyed on the SELECTED model's provider, never unconditionally on Claude —
    // the same rule `hook-chat.ts` and `automations/service.ts` state.
    //
    // `defaultProviderSelection` is `undefined` on the explicit-model branch
    // (it is only resolved when `request.model === undefined`), so falling
    // straight through to `defaultChatModelByProvider.claude` handed a
    // Codex-pinned tab with no per-tab level Claude's configured level: with
    // `codex: 'high'` and `claude: 'off'` the turn silently ran at `off`.
    const thinkingLevel =
      request.thinkingLevel ??
      defaultProviderSelection?.thinkingLevel ??
      preferences.defaultChatModelByProvider[selectedProviderType]
        ?.thinkingLevel ??
      preferences.defaultChatModelByProvider.claude.thinkingLevel;
    const selectedPluginSelections = withRequiredPipelineEditorSkill(
      request.pluginSelections ?? preferences.pipelineEditorPluginSelections,
    );
    const persistedDispatchMetadata = await readPersistedChatDispatchMetadata(
      request.projectId,
      request.worktreeId,
      request.chatId,
    ).catch(
      (): PersistedChatDispatchMetadata =>
        ({}) satisfies PersistedChatDispatchMetadata,
    );
    const executionHarness =
      // A cross-lane substitution invalidates every remembered harness: the
      // model that will actually run is the substituted one, so the harness
      // follows it rather than the lane this chat used to be on.
      (laneSubstitutedProviderType
        ? resolveFreshPinHarness(selectedModel, { intent: 'turn-routing' })
        : undefined) ??
      getSessionExecutionHarness(
        request.projectId,
        request.worktreeId,
        request.chatId,
      ) ??
      persistedDispatchMetadata.executionHarness ??
      (persistedDispatchMetadata.model
        ? resolveFreshPinHarness(persistedDispatchMetadata.model, {
            intent: 'turn-routing',
          })
        : undefined) ??
      resolveFreshPinHarness(selectedModel, { intent: 'turn-routing' });
    if (!executionHarness)
      throw new WorkflowChatSendRefusedError(
        'The selected model has no execution harness.',
      );

    const runtime = await checkWorkflowSendAdmission(
      (): ReturnType<typeof resolveAgentModelRuntime> =>
        resolveAgentModelRuntime({
          projectId: request.projectId,
          model: selectedModel,
          systemPromptAppend,
          pluginSelections: selectedPluginSelections,
          providerType: selectedProviderType,
          executionHarness,
        }),
    );
    const model = runtime.runtimeModel;
    const providerType = runtime.providerType;
    // Workflow chats keep no native provider history on disk. Only Claude
    // (`persistSession: false`) and Codex (ephemeral threads), including
    // Ollama through either, can run that way; refuse any other harness
    // before the prompt or settings are saved.
    if (
      !isWorkflowAssistantHarness(runtime.executionHarness ?? executionHarness)
    )
      throw new WorkflowChatSendRefusedError(
        WORKFLOW_ASSISTANT_HARNESS_REFUSAL,
      );
    if (
      request.executionHarness !== undefined &&
      request.executionHarness !== executionHarness &&
      // Callers forward the tab's persisted harness, so a substituted turn
      // arrives holding the OLD lane's harness. Throwing on that is the same
      // dead end the substitution removes.
      laneSubstitutedProviderType === undefined
    ) {
      throw new WorkflowChatSendRefusedError(
        'Pipeline Editor execution harness does not match host-owned routing',
      );
    }
    // An enforced organization gateway is judged here, before the prompt or
    // settings are saved, so the composer keeps the draft (CAN-6701). The
    // session gate re-checks after saving.
    await assertTurnModelGatewayRoute(
      selectedModel,
      selectedProviderType,
      () =>
        resolveAiCreditsScopeOwner({
          kind: 'work',
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        }),
      'before-save',
      { deferToPolicy: true },
    );
    const pluginSelections =
      runtime.pluginSelections ?? selectedPluginSelections;
    const runtimeSystemPromptAppend =
      runtime.systemPromptAppend ?? systemPromptAppend;
    const cwd = await resolvePipelineEditorCwd(request.worktreeId);
    // A workflow scope's attachments are sealed records: the turn names them
    // by blob id and the provider reads them in memory (phase 01e4).
    const workflowScope = isWorkflowAssistantScopeId(request.worktreeId);
    const inMemoryAttachments =
      workflowScope && request.attachmentPaths?.length
        ? await resolveWorkflowAttachmentRefs(
            request.worktreeId,
            request.attachmentPaths,
            getWorkflowAttachmentStore(),
          )
        : [];
    const submittedText = buildSubmittedMessageText({
      text: request.text,
      fileReferences: request.fileReferences,
      ...(workflowScope
        ? {}
        : {
            attachmentPaths: request.attachmentPaths,
            attachmentPromptContexts: request.attachmentPromptContexts,
          }),
      attachmentBaseDir: getWorktreeAttachmentsDir(
        request.projectId,
        request.worktreeId,
      ),
      cwd,
      inputMode: request.inputMode,
    });
    const visibleSubmittedText =
      inMemoryAttachments.length > 0
        ? [
            submittedText,
            '',
            workflowAttachmentNotice(
              inMemoryAttachments,
              PIPELINE_EDITOR_TOOL_REGISTRY.workflow_attachment_read
                .displayName,
            ),
          ].join('\n')
        : submittedText;
    const providerSubmittedText = request.hiddenContext?.text
      ? [request.hiddenContext.text, '', visibleSubmittedText].join('\n')
      : visibleSubmittedText;

    if (
      shouldRecreateSessionOnNextTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
      )
    ) {
      await destroySession(
        request.projectId,
        request.worktreeId,
        request.chatId,
      );
    }

    const pipelineEditorRuntime = createPipelineEditorToolRuntime(
      options.toolSurfaces,
      {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        providerType,
        pluginSelections,
        deferredToolsAllowed:
          executionHarness !== 'cursor' &&
          request.deferredToolsAllowed !== false,
        ...(model ? { model } : {}),
        // The turn the provider is running, so a newer binding never leaks
        // into a turn already in flight.
        getTurn: () =>
          runningPipelineEditorTurn(
            editorChat,
            getProviderTurnUserMessageId(
              editorChat.projectId,
              editorChat.worktreeId,
              editorChat.chatId,
            ),
          ),
      },
    );
    const toolProfileHash = stableHash({
      mode: 'pipeline-editor',
      providerType,
      model,
      thinkingLevel,
      pluginSelections,
      deferredToolsAllowed:
        executionHarness !== 'cursor' && request.deferredToolsAllowed !== false,
      tools: Object.values(PIPELINE_EDITOR_TOOL_REGISTRY).map((tool) => ({
        key: tool.canonicalKey,
        claude: tool.claudeToolName,
        codex: tool.codexToolName,
      })),
    });
    const modelConfig = resolveProviderModelConfig(
      executionHarness,
      { thinkingLevel, modelConfig: request.modelConfig },
      preferences.providerModelConfigDefaults,
    );
    // Read before the approval below: a change from here to begin moves it,
    // and the turn then carries no launch (CAN-6995).
    const approvalRevision = chatTurnApprovalRevision(request);
    const turnApproval = await resolveChatTurnApprovalAuthority(request);
    const chatStateService = getChatStateService();
    await checkWorkflowSendAdmission(
      (): Promise<boolean> =>
        chatStateService.ensureChatForTrustedSend({
          ...request,
          approvalMode: turnApproval.chatApprovalMode,
          providerType,
          model: selectedModel,
          modelConfig,
          pluginSelections,
        }),
    );
    if (deferredToolsReloadEnabledResources === undefined) {
      const promptCommitted = await chatStateService.ingestProviderEvent({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        data: buildTrustedUserPromptEvent({ ...request, providerType, model }),
        mutationId: `${request.chatId}:${request.userMessageId}:user-prompt`,
        providerType,
        turnUserMessageId: request.userMessageId,
      });
      if (!promptCommitted) {
        const accepted = await chatStateService.hasMutation(
          { projectId: request.projectId, worktreeId: request.worktreeId },
          `${request.chatId}:${request.userMessageId}:accepted`,
        );
        if (accepted) return;
      }
    }
    if (deferredToolsReloadEnabledResources === undefined) {
      scheduleChatSummary({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        cwd,
        getWindow: options.getMainWindow,
        // The sentinel project is not a real worktree, so the default
        // worktree-chat link target would render a dead "Inspect" button.
        // Point it at the Pipelines page where the editor chat lives.
        linkTarget: {
          page: 'pipelines',
          kind: 'pipeline-editor',
          // The chat's scope, so Inspect finds it in its own drawer.
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        // A workflow scope's summary works for its pinned owner; the shared
        // editor chat's still resolves its own (Personal).
        ...(isWorkflowScopeTurn(turnIdentity)
          ? { workOwner: Promise.resolve(turnIdentity.originOwner) }
          : {}),
      });
    }
    let executionUserMessageId = request.userMessageId;
    const rejectedRoutedRoots = new Map<string, ChatQueueRevivalLease>();
    const deliverProviderEvent = (data: unknown): void => {
      getExecutionObservabilityIngest().observeChatEvent(
        request.projectId,
        request.worktreeId,
        request.chatId,
        data,
      );
      sendPipelineEditorChatEvent(
        options.getMainWindow,
        request.projectId,
        request.worktreeId,
        request.chatId,
        data,
        { providerType, ...(model ? { model } : {}) },
      );
      const eventData = isRecord(data) ? data : null;
      if (eventData && isTerminalChatEventData(eventData)) {
        if (
          deferredToolsReloadCoordinator.hasActiveReload({
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
          })
        ) {
          return;
        }
        const status = getChatTurnAuditStatus(eventData);
        getChatQueueService().onTurnTerminal(
          request,
          status === 'success'
            ? 'complete'
            : status === 'failure'
              ? 'error'
              : 'cancelled',
          executionUserMessageId,
        );
        const error =
          eventData.type === 'error'
            ? typeof eventData.error === 'string'
              ? eventData.error
              : 'Unknown error'
            : eventData.is_error === true &&
                typeof eventData.result === 'string'
              ? eventData.result
              : undefined;
        getExecutionObservabilityIngest().completeChatTurn(
          request.projectId,
          request.worktreeId,
          request.chatId,
          status,
          error,
        );
      }
    };
    let providerEventCommitTail = Promise.resolve();
    let providerEventSequence = 0;
    const commitAcceptance = retryableAcceptance(async () => {
      await chatStateService.ingestProviderEvent({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        data: {
          type: 'canopy_user_prompt_accepted',
          canopy_turn_user_message_id: request.userMessageId,
        },
        mutationId: `${request.chatId}:${request.userMessageId}:accepted`,
        providerType,
        turnUserMessageId: request.userMessageId,
      });
    });
    let handedOff = false;
    const noteHandedOff = (): void => {
      if (handedOff) return;
      handedOff = true;
      observedTurnOpenBeforeSend = false;
      options.onTurnAccepted?.();
    };
    // Served and staged turns share this acceptance. The provider has the
    // prompt, so a failed write never fails the send: it is logged here, or
    // by the core for its own write, and retried before each provider event
    // (CAN-9964). A reload continues a turn whose prompt was accepted before.
    const acceptHandedOffPrompt = async (): Promise<void> => {
      if (deferredToolsReloadEnabledResources !== undefined) return;
      await commitAcceptance().catch((error: unknown) =>
        logMainProcessError(
          'Failed to commit a Pipeline Editor acceptance',
          error,
        ),
      );
    };
    setLiveApprovalMode(
      request.projectId,
      request.worktreeId,
      request.chatId,
      turnApproval.chatApprovalMode,
    );
    const chatScope = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    };
    // A deferred-tools continuation resumes the turn that asked for the
    // reload, so its replay keeps that turn's request and saved effects.
    const continuedUserMessageId = request.deferredToolsReloadRequestId
      ? request.userMessageId
      : undefined;
    const nativeHistory: NonNullable<AgentSessionOptions['nativeHistory']> = {
      persist: false,
      recoverHistory: (userMessageId: string | undefined) =>
        readNativeHistoryReplayPrompt(chatScope, userMessageId, {
          throughTurn:
            continuedUserMessageId !== undefined &&
            userMessageId === continuedUserMessageId,
        }),
      forgetNativeConversation: () => forgetNativeConversationId(chatScope),
    };
    // No live session means the next one starts a new native conversation.
    if (!getSession(request.projectId, request.worktreeId, request.chatId))
      await nativeHistory.forgetNativeConversation();
    const sessionOptions: AgentSessionOptions = {
      cwd,
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
      planMode: false,
      approvalMode: turnApproval.approvalMode,
      sessionApprovalRules: turnApproval.sessionApprovalRules,
      thinkingLevel: modelConfig.thinkingLevel,
      modelConfig,
      model,
      selectedModel,
      // No native session id is ever resumed: earlier turns are replayed
      // from the Canopy transcript whenever a new conversation starts.
      nativeHistory,
      pluginSelections,
      deferredToolsAllowed:
        executionHarness !== 'cursor' && request.deferredToolsAllowed !== false,
      systemPromptAppend: runtimeSystemPromptAppend,
      providerType,
      executionHarness,
      codexAppServerIdleTimeoutMinutes:
        agentProcessIdleTimeoutMinutes(preferences),
      codexMultiAgentEnabled: false,
      rtkEnabled:
        executionHarness === 'claude' ? preferences.rtkEnabled : false,
      assistantMode: 'pipeline-editor',
      toolProfileHash,
      pipelineEditorRuntime,
    };
    const startObservedChatTurn = (): void => {
      getExecutionObservabilityIngest().startChatTurn({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        provider: providerType,
        model,
        requestedModel: selectedModel,
        modelSource: getModelSource(model),
        executionHarness,
        serviceTier:
          executionHarness === 'codex'
            ? codexServiceTierForModelConfig(modelConfig)
            : undefined,
        aiCreditsRouted: isSessionAiCreditsRouted(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        accountProxyRouted: isSessionAccountProxyRouted(
          request.projectId,
          request.worktreeId,
          request.chatId,
        ),
        originalUserText: request.text,
        submittedText: visibleSubmittedText,
        fileReferences: request.fileReferences,
        planMode: false,
        systemPromptAppend,
        userMessageId: request.userMessageId,
        isStandalone: false,
        assistantMode: 'pipeline-editor',
        initiationSource: request.initiationSource ?? 'user',
      });
    };
    const registerDeferredToolsResume = (): void => {
      deferredToolsReloadCoordinator.registerResumeHandler(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        async (reloadRequest) => {
          reloadRequest.signal.throwIfAborted();
          await dispatchPipelineEditorChatMessage(
            {
              ...request,
              userMessageId: reloadRequest.userMessageId,
              text: reloadRequest.continuationText,
              providerType: reloadRequest.providerType ?? providerType,
              pluginSelections:
                reloadRequest.pluginSelections ?? pluginSelections,
              hiddenContext: undefined,
              fileReferences: undefined,
              attachmentPaths: undefined,
              attachmentPromptContexts: undefined,
              deferredToolsReloadEnabledResources:
                reloadRequest.enabledResources,
              deferredToolsReloadRequestId: reloadRequest.requestId,
            },
            options,
          );
          if (reloadRequest.signal.aborted) {
            await destroySession(
              request.projectId,
              request.worktreeId,
              request.chatId,
            );
            reloadRequest.signal.throwIfAborted();
          }
        },
      );
    };
    const handleProviderEvent = (
      data: unknown,
      markPersistenceSettled?: () => void,
    ): Promise<void> => {
      // Route acceptance is keyed by this original routed event object.
      const turnRootAcceptance = getTurnRootAcceptance(data);
      const sequence = providerEventSequence;
      providerEventSequence += 1;
      providerEventCommitTail = providerEventCommitTail
        .then(async () => {
          if (handedOff) await acceptHandedOffPrompt();
          const pickupRootUserMessageId =
            isRecord(data) &&
            data.type === 'canopy_input_delivery' &&
            data.phase === 'picked-up' &&
            data.startsTurn === true &&
            typeof data.userMessageId === 'string'
              ? data.userMessageId
              : undefined;
          const eventData = isRecord(data) ? data : undefined;
          const taggedRootUserMessageId =
            typeof eventData?.canopy_turn_user_message_id === 'string'
              ? eventData.canopy_turn_user_message_id
              : undefined;
          const rejectedRootLease = taggedRootUserMessageId
            ? rejectedRoutedRoots.get(taggedRootUserMessageId)
            : undefined;
          const isIdleStatusEvent =
            eventData?.type === 'system' &&
            eventData.subtype === 'status' &&
            eventData.status === 'idle';
          if (
            isIdleStatusEvent &&
            (rejectedRootLease !== undefined ||
              (taggedRootUserMessageId === undefined &&
                rejectedRoutedRoots.size > 0))
          ) {
            // Idle is lifecycle-only for a rejected route. Let phase-13a
            // reconciliation inspect provider liveness, but never persist
            // an idle continuation under the prior execution root.
            getChatQueueService().reconcileSessionActivity();
            markPersistenceSettled?.();
            return;
          }
          if (
            pickupRootUserMessageId === undefined &&
            rejectedRootLease !== undefined &&
            !isOwnedDelegationEvent(data)
          ) {
            // Never canonicalize rejected-root output under the previous
            // execution root. A tagged terminal retries cleanup using only
            // the rejected route's exact lease and cannot release a newer
            // same-id gate through the ordinary execution-root terminal.
            // A delegate's snapshot keeps the tag of the turn that started
            // it, so it is delivered even when that root was rejected.
            if (isTerminalChatEventData(data)) {
              getChatQueueService().rollbackTurnRevival(
                request,
                rejectedRootLease,
              );
            }
            markPersistenceSettled?.();
            return;
          }
          if (
            pickupRootUserMessageId === undefined &&
            isTerminalChatEventData(data) &&
            taggedRootUserMessageId === undefined &&
            rejectedRoutedRoots.size > 0
          ) {
            // Untagged terminals have no safe root owner while a rejected
            // route is pending; never let one release the execution root.
            markPersistenceSettled?.();
            return;
          }
          const result = await chatStateService.ingestProviderEventWithResult({
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
            data,
            mutationId: request.deferredToolsReloadRequestId
              ? `${request.chatId}:${request.userMessageId}:deferred-reload:${request.deferredToolsReloadRequestId}:provider:${sequence}`
              : `${request.chatId}:${request.userMessageId}:provider:${sequence}`,
            providerType,
            turnUserMessageId: executionUserMessageId,
          });
          markPersistenceSettled?.();
          if (
            pickupRootUserMessageId !== undefined &&
            turnRootAcceptance?.accepted === true &&
            turnRootAcceptance.lease !== undefined
          ) {
            const isCanonicalPickupAccepted =
              result.pickup === 'accepted' ||
              result.pickup === 'already-accepted';
            if (isCanonicalPickupAccepted) {
              const confirmed = getChatQueueService().confirmTurnRevival(
                request,
                turnRootAcceptance.lease,
              );
              if (confirmed) {
                executionUserMessageId = pickupRootUserMessageId;
                rejectedRoutedRoots.delete(pickupRootUserMessageId);
              } else {
                getChatQueueService().rollbackTurnRevival(
                  request,
                  turnRootAcceptance.lease,
                );
                if (pickupRootUserMessageId !== executionUserMessageId) {
                  rejectedRoutedRoots.set(
                    pickupRootUserMessageId,
                    turnRootAcceptance.lease,
                  );
                }
              }
            } else if (pickupRootUserMessageId === executionUserMessageId) {
              // Stop may make canonical pickup arbitration reject a retry
              // for the currently executing root. Router arbitration can
              // still have re-armed that same-root gate, so rejecting this
              // attempt must not release it or stop its output.
            } else {
              getChatQueueService().rollbackTurnRevival(
                request,
                turnRootAcceptance.lease,
              );
              rejectedRoutedRoots.set(
                pickupRootUserMessageId,
                turnRootAcceptance.lease,
              );
            }
          }
          // Activity-only events carry no durable change but are live.
          if (result.outcome === 'not-applied') return;
          deliverProviderEvent(data);
        })
        .catch((error: unknown) => {
          markPersistenceSettled?.();
          logMainProcessError(
            `Failed to durably commit Pipeline Editor chat event for ${request.chatId}`,
            error,
          );
        });
      return providerEventCommitTail;
    };
    const servedRoute: ServedRunRouteState = {
      acceptTurnRoot: async (turnUserMessageId) => {
        await providerEventCommitTail;
        return getChatQueueService().acceptTurnRevival(
          request,
          turnUserMessageId,
        );
      },
      drainEventsBeforeRemoval: () => providerEventCommitTail,
      onRemoved: (): void => {
        rejectedRoutedRoots.clear();
      },
      // Its billing and route labels come from the session.
      sessionReplaced: startObservedChatTurn,
    };
    const launchPrompt =
      !request.deferredToolsReloadRequestId &&
      providerSubmittedText === request.text
        ? request.text
        : null;
    // Served turns record their observability start before begin: the
    // worker sends as soon as it takes the run (CAN-6995 S1b-2c).
    const servesFromLaunch =
      SERVED_TURN_SURFACES.pipeline_editor && launchPrompt !== null;
    if (servesFromLaunch) {
      startObservedChatTurn();
      observedTurnOpenBeforeSend = true;
    }
    const turnRun = await beginChatTurnRun({
      scope: {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      },
      turnId: request.userMessageId,
      eventNamespace: request.deferredToolsReloadRequestId
        ? deferredReloadEventNamespace(request.deferredToolsReloadRequestId)
        : 'initial',
      providerId: providerType,
      model: model ?? null,
      initiationSource: 'user',
      settleOn: 'root-terminal',
      launch: {
        surface: 'pipeline_editor',
        options: sessionOptions,
        approvalRevision,
        // Only the person's own message crosses; a turn whose provider is
        // sent more carries no launch (CAN-6995).
        prompt: launchPrompt,
        serving: {
          record: {
            members: {
              nativeHistory: {
                persist: false,
                continuedUserMessageId: continuedUserMessageId ?? null,
              },
              ...(pluginSelections ? { pluginSelections } : {}),
              assistantMode: 'pipeline-editor',
              toolProfileHash,
              pipelineEditorRuntime: {
                projectId: PIPELINE_EDITOR_PROJECT_ID,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
                providerType,
                model: model ?? null,
                pluginSelections: pluginSelections ?? null,
                deferredToolsAllowed:
                  executionHarness !== 'cursor' &&
                  request.deferredToolsAllowed !== false,
              },
            },
            send: {
              userInitiatedTurn: isDirectChatTurn(request),
              approval: {
                ...(request.approvalMode
                  ? { approvalMode: request.approvalMode }
                  : {}),
                ...(request.sessionApprovalRules
                  ? { sessionApprovalRules: request.sessionApprovalRules }
                  : {}),
                ...(request.admittedApproval
                  ? { admittedApproval: request.admittedApproval }
                  : {}),
              },
            },
          },
          route: servedRoute,
          transcript: handleProviderEvent,
          // Rejects on a failed write, so the core never counts it written.
          acceptedWriter: () => {
            noteHandedOff();
            return commitAcceptance();
          },
        },
      },
    });
    editorTurnRun = turnRun;
    if (turnRun.served) {
      registerDeferredToolsResume();
      await turnRun.untilAccepted();
      noteHandedOff();
      return;
    }
    const acquireSession = (): Promise<AgentSession> =>
      turnRun.execute(() =>
        getOrCreateRoutedSession(
          sessionOptions,
          turnRun.observe(handleProviderEvent),
          windowAgentInterfacePort(options.getMainWindow),
          {
            turnUserMessageId: executionUserMessageId,
            ...servedRoute,
          },
        ),
      );
    let session = await acquireSession();

    registerDeferredToolsResume();

    // Apply the exact requested Codex speed before any turn effect (audit
    // turn, provider send, acceptance). A session that cannot receive Ultra
    // fast rejects the send here instead of running at another speed; the
    // in-session admission runs again right before `turn/start`.
    const applyModelSettings = async (): Promise<void> => {
      await applyAgentSessionCodexSpeed(session, modelConfig.speed);
      await session.setContextWindow?.(modelConfig.contextWindow);
    };
    await applyModelSettings();

    if (deferredToolsReloadEnabledResources) {
      getExecutionObservabilityIngest().recordInjectedPromptForOpenChatTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
        {
          kind: 'system_prompt_append',
          provider: providerType,
          applicationCondition: 'deferred_tools_reload_continuation',
          text: request.text,
          deferredToolsReload: buildDeferredToolsReloadMetadata(
            deferredToolsReloadEnabledResources,
          ),
        },
      );
    } else if (!servesFromLaunch) {
      startObservedChatTurn();
    }

    const applyRuntimeSettings = async (): Promise<void> => {
      await session.setPlanMode(false);
      if (providerType === 'claude' && session.setRtkEnabled) {
        await session.setRtkEnabled(preferences.rtkEnabled);
      }
      if (session.setCodexAppServerIdleTimeoutMinutes) {
        await session.setCodexAppServerIdleTimeoutMinutes(
          agentProcessIdleTimeoutMinutes(preferences),
        );
      }
      const liveApprovalAuthority = await resolveChatTurnApprovalAuthority(
        request,
        { checkAdmission: false },
      );
      restrictSessionApprovalRules(
        request.projectId,
        request.worktreeId,
        request.chatId,
        liveApprovalAuthority.sessionApprovalRules,
      );
      setLiveApprovalMode(
        request.projectId,
        request.worktreeId,
        request.chatId,
        liveApprovalAuthority.chatApprovalMode,
      );
      await session.setApprovalMode(liveApprovalAuthority.approvalMode);
    };
    await applyRuntimeSettings();
    // The last awaits before the send: a policy or AI gateway change since the
    // session was acquired prepares it again (CAN-9961).
    while (turnRun.awaitsNewSession()) {
      const replaced = session;
      observedTurnOpenBeforeSend = !deferredToolsReloadEnabledResources;
      await turnRun.prepareAgain(async () => {
        session = await acquireSession();
        await applyModelSettings();
        await applyRuntimeSettings();
      });
      // Its billing and route labels come from the session.
      if (session !== replaced && !deferredToolsReloadEnabledResources)
        startObservedChatTurn();
    }
    turnRun.signal.throwIfAborted();
    // Phase 01f3: in the same tick as the handoff, a dispatch whose chat a
    // newer dispatch rebound never reaches the provider, whose tools would
    // read the newer turn's identity.
    assertPipelineEditorTurnCurrent(editorChat, request.userMessageId);
    turnRun.executeSync(() =>
      session.sendMessage(providerSubmittedText, {
        userInitiatedTurn: isDirectChatTurn(request),
        userMessageId: request.userMessageId,
        ...(inMemoryAttachments.length > 0 ? { inMemoryAttachments } : {}),
      }),
    );
    turnRun.accepted();
    noteHandedOff();
    await acceptHandedOffPrompt();
  } catch (error) {
    if (observedTurnOpenBeforeSend)
      getExecutionObservabilityIngest().completeChatTurn(
        request.projectId,
        request.worktreeId,
        request.chatId,
        editorTurnRun?.signal.aborted || error instanceof AgentRunClosedError
          ? 'cancelled'
          : 'failure',
        error instanceof Error ? error.message : String(error),
        { setupFailure: true },
      );
    editorTurnRun?.abandon(error);
    throw error;
  } finally {
    resourceGuard.release();
  }
}
