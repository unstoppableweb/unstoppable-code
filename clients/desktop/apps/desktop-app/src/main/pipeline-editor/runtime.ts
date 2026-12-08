import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { backgroundExecutionContextEnabled } from '../services/background-execution-context';
import type {
  AgentProviderType,
  AppAdvisorActionResponse,
  ChatModel,
  ChatTabPluginSelections,
  McpQuestion,
  McpQuestionAnswer,
  PipelineEditorRendererToolResponse,
  PipelineEditorRow,
} from '@canopy/desktop-shared/types';
import {
  getRendererToolRequestScopeKey,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  isPipelineEditorTurnTarget,
} from '@canopy/desktop-shared/types';
import { ASK_USER_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { type CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { ScriptOutputSnapshot } from '../mcp/script-output';
import { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';
import { parsePipelineEditorRendererToolResponse } from '../ipc/pipeline-editor';
import {
  boundPipelineEditorInterfaceTools,
  invokePipelineEditorTool,
  type PipelineEditorInterfaceToolName,
} from './editor-tools';
import {
  savePipelineEditorSnapshot,
  type PipelineEditorSaveOutcome,
} from './editor-save';
import { isPersonWorkflowAssistantTurn } from './turn-initiator';
import { getChatTurnOwnership } from '../services/chat-turn-ownership';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  PipelineEditorAction,
  PipelineEditorAutomationAction,
} from './definitions';
import { getPipelineEditorHomeDir } from '../lib/paths';
import {
  getBuiltinActionDefinition,
  type BuiltinActionDefinitionResult,
} from './builtin-actions';
import { getWorkflowAttachmentStore } from './workflow-attachments';
import {
  createWorkflowTurnAttachments,
  type WorkflowTurnAttachments,
} from './workflow-turn-attachments';
import {
  WorkflowChatScopeAccessError,
  WorkflowTurnOwnerChangedError,
  isWorkflowBoundTurn,
  runWithWorkflowTurnOwner,
  type WorkflowTurnIdentity,
} from './workflow-scope-access';

export interface PipelineEditorToolRuntime extends CanopyInjectedToolRuntime {
  dispatchEditorAction(
    action: PipelineEditorAction,
    requestId?: string,
  ): Promise<PipelineEditorRendererToolResponse>;
  requestEditorState(
    requestId?: string,
  ): Promise<PipelineEditorRendererToolResponse>;
  listPipelines(requestId?: string): Promise<PipelineEditorRow[]>;
  /**
   * Resolve the raw `action.yml` for a bundled builtin action. Reads the
   * brand-prepared bundled resources in the main process — no renderer
   * round-trip — so it is synchronous.
   */
  getBuiltinActionDefinition(name: string): BuiltinActionDefinitionResult;
  /**
   * List, read, create or change an automation through the same resource
   * action path, owner checks and agent policy as every other agent surface.
   * The editor has no project, so it acts in the selected owner, as
   * Orchestrator does.
   */
  dispatchAutomationAction(
    action: PipelineEditorAutomationAction,
    options?: { requestId?: string; signal?: AbortSignal },
  ): Promise<AppAdvisorActionResponse>;
  /**
   * A workflow assistant scope's turn-bound attachments (phase 01e4); absent
   * for the shared editor chat.
   */
  workflowAttachments?: WorkflowTurnAttachments;
}

export interface PipelineEditorToolRuntimeSurfaces {
  getMainWindow: () => BrowserWindow | null;
  /**
   * The root message id of the turn running in assistant chat `chatId`, if
   * known. Defaults to the chat's canonical turn state.
   */
  readTurnUserMessageId?: (chatId: string) => string | undefined;
}

/** The root message id of the turn the chat's canonical state has running. */
function canonicalTurnUserMessageId(
  target: Pick<
    PipelineEditorToolRuntimeIdentity,
    'projectId' | 'worktreeId' | 'chatId'
  >,
): string | undefined {
  const ownership = getChatTurnOwnership();
  if (!ownership.isBound()) return undefined;
  const snapshot = ownership.getSnapshot(target);
  return (snapshot.receipt?.state.current ?? snapshot.committed?.state.current)
    ?.userMessageId;
}

export interface PipelineEditorToolRuntimeIdentity {
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType: AgentProviderType;
  model?: ChatModel;
  pluginSelections?: ChatTabPluginSelections;
  deferredToolsAllowed?: boolean;
  /**
   * The workflow and owner of the chat's running turn (phase 01f3), read on
   * every call: a reused provider session keeps this runtime across turns.
   * Its editor tools and attachment reads act only while that owner is
   * selected.
   */
  getTurn?: () => WorkflowTurnIdentity | undefined;
}

const OTHER_WORKFLOW_MESSAGE =
  "This chat belongs to one workflow, so it can't open or create another. Open that workflow and use its own chat.";

/**
 * Runs a turn's editor tool for the turn's owner only. A refusal is the
 * tool's failed result, so the agent says why instead of the turn failing.
 */
async function forTurnOwner(
  identity: PipelineEditorToolRuntimeIdentity,
  requestId: string,
  run: () => Promise<PipelineEditorRendererToolResponse>,
): Promise<PipelineEditorRendererToolResponse> {
  const turn = identity.getTurn?.();
  if (!turn) return run();
  try {
    return await runWithWorkflowTurnOwner(turn, run);
  } catch (error) {
    if (
      error instanceof WorkflowTurnOwnerChangedError ||
      error instanceof WorkflowChatScopeAccessError
    )
      return { requestId, ok: false, error: error.message };
    throw error;
  }
}

/**
 * The runtime identity for one tool call, its turn read once when the call
 * starts: every check and write of the call uses that turn, even when the
 * chat's next turn is bound while the call waits.
 */
function forThisCall(
  identity: PipelineEditorToolRuntimeIdentity,
): PipelineEditorToolRuntimeIdentity {
  const turn = identity.getTurn?.();
  return { ...identity, getTurn: () => turn };
}

/** A workflow scope's turn stays on its own workflow. */
function opensOtherWorkflow(
  action: PipelineEditorAction,
  identity: PipelineEditorToolRuntimeIdentity,
): boolean {
  const turn = identity.getTurn?.();
  return (
    turn !== undefined &&
    isWorkflowBoundTurn(turn) &&
    (action.type === 'pipeline.open' || action.type === 'pipeline.create')
  );
}

/** The editor tool call of one turn, in its own scope. */
function editorToolCall(
  identity: PipelineEditorToolRuntimeIdentity,
  requestId: string,
  boundTools: readonly InterfaceToolName[],
): (
  toolName: PipelineEditorInterfaceToolName,
  args?: Record<string, unknown>,
) => Promise<PipelineEditorRendererToolResponse> {
  const turn = identity.getTurn?.();
  const originScopeId =
    turn && isWorkflowBoundTurn(turn) ? turn.originScopeId : undefined;
  // The window checks the owner it shows as it acts, so a snapshot or list
  // is never another owner's. Without background execution contexts every
  // turn is Personal and the owner never changes.
  const originOwner =
    turn && backgroundExecutionContextEnabled()
      ? serializeWorkspaceContext(turn.originOwner)
      : undefined;
  return (toolName, args) =>
    invokePipelineEditorTool({
      toolName,
      requestId,
      chatId: identity.chatId,
      worktreeId: identity.worktreeId,
      ...(originScopeId ? { originScopeId } : {}),
      ...(originOwner ? { originOwner } : {}),
      boundTools,
      ...(args ? { args } : {}),
    });
}

function unavailableScriptOutput(message: string): ScriptOutputSnapshot {
  return {
    found: false,
    lines: [],
    error: `surface_unavailable: ${message}`,
  };
}

const INVALID_RESULT = 'The window returned an invalid result.';
const COMPLETED_RESPONSE_CACHE_LIMIT = 100;

// A provider can retry a tool call under the same tool use id. Keyed by chat
// plus request id, a retry joins the call in flight or gets its result, and
// never runs the editor action, its save, or an automation write a second
// time.
function createOnce<T>(): (
  chatId: string,
  requestId: string,
  run: () => Promise<T>,
) => Promise<T> {
  const inFlight = new Map<string, Promise<T>>();
  const completed = new Map<string, T>();
  return (chatId, requestId, run) => {
    const key = getRendererToolRequestScopeKey(requestId, chatId);
    const cached = completed.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const running = inFlight.get(key);
    if (running) return running;
    const pending = run().then((response) => {
      completed.set(key, response);
      while (completed.size > COMPLETED_RESPONSE_CACHE_LIMIT) {
        const oldest = completed.keys().next().value;
        if (oldest === undefined) break;
        completed.delete(oldest);
      }
      return response;
    });
    inFlight.set(key, pending);
    void pending.finally(() => inFlight.delete(key)).catch(() => undefined);
    return pending;
  };
}

const once = createOnce<PipelineEditorRendererToolResponse>();
const onceAutomation = createOnce<AppAdvisorActionResponse>();

/**
 * A schedule an unattended turn wrote would name the assistant chat as its
 * agent author, which fire time reads as the person's; so only a turn the
 * person started creates or changes one (as only one saves a workflow).
 */
function unattendedScheduleWriteResponse(): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: false,
    error: {
      code: 'authorization_conflict',
      message:
        "The workflow assistant creates and changes schedules only in a turn the person started from its chat. Ask the person to request it there, or to change the schedule on the workflow's page.",
    },
  };
}

function stoppedTurnResponse(): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: false,
    error: {
      code: 'execution_failed',
      message:
        'The turn was stopped, so the automation was not read or changed.',
    },
  };
}

/** Today's field order for a result built in main. */
function normalized(
  response: PipelineEditorRendererToolResponse,
): PipelineEditorRendererToolResponse {
  const parsed = parsePipelineEditorRendererToolResponse(response);
  if (!parsed)
    return { requestId: response.requestId, ok: false, error: INVALID_RESULT };
  delete parsed.snapshot;
  return parsed;
}

/**
 * CAN-5822: the window hands over its draft (`prepare_save`, or the YAML it
 * just applied for `set_yaml`); main saves it through core with the revision
 * the editor loaded, then the window adopts what core saved. A failed or
 * refused save leaves the editor's draft unsaved, never lost.
 */
async function saveFromWindow(
  prepared: PipelineEditorRendererToolResponse,
  call: (
    toolName: PipelineEditorInterfaceToolName,
    args?: Record<string, unknown>,
  ) => Promise<PipelineEditorRendererToolResponse>,
  identity: PipelineEditorToolRuntimeIdentity,
  personTurn: boolean,
): Promise<PipelineEditorRendererToolResponse> {
  if (!prepared.ok) return normalized(prepared);
  const { snapshot } = prepared;
  if (!snapshot)
    return normalized({
      requestId: prepared.requestId,
      ok: false,
      error: INVALID_RESULT,
    });
  let outcome: PipelineEditorSaveOutcome;
  try {
    // A new draft is saved for the owner of the initiating turn.
    const turn = identity.getTurn?.();
    outcome = await savePipelineEditorSnapshot(
      snapshot,
      identity,
      personTurn,
      turn ? serializeWorkspaceContext(turn.originOwner) : undefined,
    );
  } catch (error: unknown) {
    outcome = {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to save workflow',
    };
  }
  // Reported whatever happened, so the editor frees its save guard. An
  // editor that cannot adopt keeps showing unsaved edits; its next save
  // is refused as stale rather than overwriting this one.
  const adopted = await call('ui.pipeline_editor.adopt_saved', {
    snapshotId: snapshot.id,
    ...(outcome.ok && outcome.saved ? { saved: outcome.saved } : {}),
    ...(!outcome.ok && outcome.reconciliationRequired
      ? { reconciliationRequired: outcome.reconciliationRequired }
      : {}),
  });
  if (!adopted.ok)
    logMainProcessWarn(
      '[pipeline-editor] the editor could not take its save report',
      adopted.error,
    );
  return normalized({
    requestId: prepared.requestId,
    ok: outcome.ok,
    ...(outcome.ok ? {} : { error: outcome.error }),
    ...(prepared.originChatId ? { originChatId: prepared.originChatId } : {}),
    ...(prepared.pipelineYaml === undefined
      ? {}
      : { pipelineYaml: prepared.pipelineYaml }),
    isDirty: outcome.ok ? false : (prepared.isDirty ?? true),
    ...(prepared.validation ? { validation: prepared.validation } : {}),
    readonly: false,
  });
}

async function runEditorAction(
  action: PipelineEditorAction,
  identity: PipelineEditorToolRuntimeIdentity,
  personTurn: boolean,
  call: (
    toolName: PipelineEditorInterfaceToolName,
    args?: Record<string, unknown>,
  ) => Promise<PipelineEditorRendererToolResponse>,
): Promise<PipelineEditorRendererToolResponse> {
  switch (action.type) {
    case 'pipeline.list':
      return call('ui.pipeline_editor.list');
    case 'pipeline.open':
      return call('ui.pipeline_editor.open', { locator: action.locator });
    case 'pipeline.create':
      return call('ui.pipeline_editor.create');
    case 'pipeline.get_current':
      return call('ui.pipeline_editor.get_current');
    case 'pipeline.set_yaml':
      return saveFromWindow(
        await call('ui.pipeline_editor.set_yaml', { yaml: action.yaml }),
        call,
        identity,
        personTurn,
      );
    case 'pipeline.save':
      return saveFromWindow(
        await call('ui.pipeline_editor.prepare_save'),
        call,
        identity,
        personTurn,
      );
    case 'navigation.to_list':
      return call('ui.pipeline_editor.to_list');
  }
}

export function createPipelineEditorToolRuntime(
  surfaces: PipelineEditorToolRuntimeSurfaces,
  identity: PipelineEditorToolRuntimeIdentity,
): PipelineEditorToolRuntime {
  const readTurn =
    surfaces.readTurnUserMessageId ??
    ((): string | undefined => canonicalTurnUserMessageId(identity));
  // Whether the person started the turn running now: its root is a message
  // they sent. Read once per call, before the call awaits anything, since the
  // session and this runtime outlive a turn and a later turn, or a turn the
  // provider started on its own, must never lend a call its authority.
  const personTurnNow = (): boolean =>
    isPersonWorkflowAssistantTurn(identity.chatId, readTurn(identity.chatId));
  return {
    deferredToolsRuntime: {
      scope: {
        projectId: identity.projectId,
        worktreeId: identity.worktreeId,
        chatId: identity.chatId,
      },
      providerType: identity.providerType,
      interfaceMode: 'canopy',
      assistantMode: 'pipeline-editor',
      pluginSelections: identity.pluginSelections,
      allowed: identity.deferredToolsAllowed !== false,
    },

    requestUserAnswers: (
      questions: McpQuestion[],
      options?: { toolUseId?: string; signal?: AbortSignal },
    ): Promise<McpQuestionAnswer[]> =>
      requestAnswersFromRenderer({
        sessionKey: `${identity.projectId}/${identity.worktreeId}/${identity.chatId}`,
        projectId: identity.projectId,
        worktreeId: identity.worktreeId,
        chatId: identity.chatId,
        questions,
        getWindow: surfaces.getMainWindow,
        toolUseId: options?.toolUseId,
        providerType: identity.providerType,
        model: identity.model,
        askUserTimeoutMs: ASK_USER_TIMEOUT_MS,
        signal: options?.signal,
      }),

    loadScriptOutput: () =>
      Promise.resolve(
        unavailableScriptOutput(
          'Pipeline Editor chat is not attached to a real worktree script log.',
        ),
      ),

    // The owner check wraps the retry cache too, so a retried call whose
    // owner was switched gets nothing, not the first call's result.
    dispatchEditorAction: (action, requestId = randomUUID()) => {
      const call = forThisCall(identity);
      const personTurn = personTurnNow();
      return forTurnOwner(call, requestId, () =>
        once(identity.chatId, requestId, async () => {
          if (opensOtherWorkflow(action, call))
            return { requestId, ok: false, error: OTHER_WORKFLOW_MESSAGE };
          const boundTools = await boundPipelineEditorInterfaceTools(
            identity.chatId,
            identity.worktreeId,
          );
          return runEditorAction(
            action,
            call,
            personTurn,
            editorToolCall(call, requestId, boundTools),
          );
        }),
      );
    },

    requestEditorState: (requestId = randomUUID()) => {
      const call = forThisCall(identity);
      return forTurnOwner(call, requestId, () =>
        once(identity.chatId, requestId, async () =>
          editorToolCall(
            call,
            requestId,
            await boundPipelineEditorInterfaceTools(
              identity.chatId,
              identity.worktreeId,
            ),
          )('ui.pipeline_editor.get_current'),
        ),
      );
    },

    listPipelines: async (
      requestId = randomUUID(),
    ): Promise<PipelineEditorRow[]> => {
      const call = forThisCall(identity);
      const response = await forTurnOwner(call, requestId, () =>
        once(identity.chatId, requestId, async () =>
          editorToolCall(
            call,
            requestId,
            await boundPipelineEditorInterfaceTools(
              identity.chatId,
              identity.worktreeId,
            ),
          )('ui.pipeline_editor.list'),
        ),
      );
      if (!response.ok) {
        throw new Error(response.error ?? 'Failed to list pipelines.');
      }
      return response.pipelines ?? [];
    },

    getBuiltinActionDefinition: (name) => getBuiltinActionDefinition(name),

    dispatchAutomationAction: (action, options) => {
      // Phase 01f3b: the change acts for the owner of the turn making it.
      const turn = identity.getTurn?.();
      return onceAutomation(
        identity.chatId,
        options?.requestId ?? randomUUID(),
        async () => {
          const personTurn = personTurnNow();
          if (options?.signal?.aborted) return stoppedTurnResponse();
          // Deferred: the resource actions pull in the automation service graph.
          const { dispatchAgentResourceAction } =
            await import('../canopy-tools/resource-actions');
          // The turn may have stopped while the module loaded.
          if (options?.signal?.aborted) return stoppedTurnResponse();
          if (
            !personTurn &&
            (action.type === 'automation.create' ||
              action.type === 'automation.update')
          )
            return unattendedScheduleWriteResponse();
          return dispatchAgentResourceAction(action, {
            projectId: identity.projectId,
            worktreeId: identity.worktreeId,
            chatId: identity.chatId,
            cwd: getPipelineEditorHomeDir(),
            executionScope: 'directory',
            getWindow: surfaces.getMainWindow,
            ...(options?.signal ? { signal: options.signal } : {}),
            // CAN-7370: a schedule change asks in this chat first.
            ...(options?.requestId
              ? { scheduleChangeAsk: { toolUseId: options.requestId } }
              : {}),
            ...(turn ? { pinnedCallerOwner: turn.originOwner } : {}),
            // The person's turn: a schedule it writes is theirs.
            ...(personTurn ? { personTurn: true as const } : {}),
          });
        },
      );
    },

    worktreeWatcherRuntime: undefined,
    worktreeActionRuntime: undefined,
    ...(identity.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isWorkflowAssistantScopeId(identity.worktreeId)
      ? {
          workflowAttachments: forTurnOwnerAttachments(
            createWorkflowTurnAttachments(
              identity.worktreeId,
              getWorkflowAttachmentStore(),
            ),
            identity.getTurn,
          ),
        }
      : {}),
  };
}

export function assertPipelineEditorIdentity(
  projectId: string,
  worktreeId: string,
): void {
  if (!isPipelineEditorTurnTarget(projectId, worktreeId)) {
    throw new Error(
      'Pipeline Editor chat must use the pipeline-editor project with its legacy scope or a workflow assistant scope.',
    );
  }
}

/**
 * A workflow scope's turn attachments, read only for the turn's owner: a read
 * after another owner was selected is unavailable, as a missing blob is.
 */
function forTurnOwnerAttachments(
  attachments: WorkflowTurnAttachments,
  getTurn: (() => WorkflowTurnIdentity | undefined) | undefined,
): WorkflowTurnAttachments {
  if (!getTurn) return attachments;
  return {
    scopeId: attachments.scopeId,
    bindTurn: (turnId, refs) => attachments.bindTurn(turnId, refs),
    read: async (blobId) => {
      const turn = getTurn();
      if (!turn) return attachments.read(blobId);
      try {
        return await runWithWorkflowTurnOwner(turn, () =>
          attachments.read(blobId),
        );
      } catch (error) {
        if (
          error instanceof WorkflowTurnOwnerChangedError ||
          error instanceof WorkflowChatScopeAccessError
        )
          return { ok: false, reason: 'unavailable' };
        throw error;
      }
    },
  };
}
