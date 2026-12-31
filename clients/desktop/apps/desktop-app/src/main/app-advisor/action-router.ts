import { createHash, randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import { z } from 'zod';
import type {
  AppAdvisorSharedArtifactAction,
  SharedArtifactAction,
} from '@canopy/agent-actions';
import { scriptPreferencesActionSchema } from '@canopy/agent-actions/families/settings/script-preferences';
import type {
  AdvisorActionRunOutcome,
  AdvisorActionRunRequest,
  AdvisorActionRuns,
} from '@canopy/core-runtime/node/agent/advisor';
import {
  appAdvisorActionDisposition,
  type AppAdvisorActionDisposition,
} from '@canopy/desktop-shared/lib/app-advisor-action-dispositions';
import { PIPELINE_ASSISTANT_CREATION_UNCONFIRMED_MESSAGE } from '@canopy/desktop-shared/lib/app-advisor-replay';
import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';
import type {
  AppAdvisorActionResponse,
  AppAdvisorWorkflowAssistantRoute,
} from '@canopy/desktop-shared/types';
import { executeDesktopAgentActionTool } from '../agent-actions/desktop-surface';
import { dispatchDesktopEditorSetupReview } from '../agent-actions/desktop-editor-setup-port';
import { dispatchDesktopCloudChats } from '../agent-actions/desktop-cloud-chats-port';
import { dispatchDesktopConversation } from '../agent-actions/desktop-conversation-port';
import { dispatchDesktopSlackThread } from '../agent-actions/desktop-slack-thread-port';
import { dispatchDesktopScriptPreferences } from '../agent-actions/desktop-script-preferences-port';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { getBotHomeDirForProjectId } from '../lib/paths';
import type { BrowserWindow } from 'electron';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  AgentResourceAction,
  AgentResourceActionRuntime,
} from '../canopy-tools/resource-actions';
import { readLocalFileContent } from '../ipc/file-preview';
import {
  APP_ADVISOR_CANCELLED_MESSAGE,
  readCompletedAppAdvisorRendererTool,
  routeRendererToolRequest,
  type AppAdvisorPipelineAssistantContext,
  type ReadAppAdvisorPipelineAssistantContext,
} from '../ipc/app-advisor';
import { localMainWindowServes } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { requireAuthorizedProject } from '../project-discovery/owner-policy';
import { canonicalProjectTaskId } from '../project-discovery/task-reference';
import { validateAbsolutePath, validateId } from '../lib/validation';
import {
  appAdvisorActionCaller,
  missingAppAdvisorGrants,
} from './action-caller';
import {
  appAdvisorActionSchema,
  type dispatchActionSchema,
} from './definitions';
import { dispatchAppAdvisorPipelineList } from './pipeline-list-makers';
import {
  heldBackForBackgroundTurn,
  presentAppAdvisorAction,
} from './presentation-tools';
import { presentationDeferredResponse } from './presentation-held-back';
import type { AppAdvisorToolRuntime } from './runtime';
import {
  appAdvisorPipelineRunDispatch,
  type AppAdvisorToolContext,
} from './tool-executor';

export interface AppAdvisorActionCall {
  /** The provider's tool call id (getDispatchRequestId); undefined when the provider gave none. */
  readonly toolUseId: string | undefined;
  readonly expectedUiRevision?: number;
  readonly context?: AppAdvisorToolContext;
}

/** The model-visible texts this module adds (tests import them). */
export const APP_ADVISOR_ACTION_TEXTS: {
  readonly unknownType: (type: string) => string;
  readonly missingGrant: string;
  readonly conflict: string;
  readonly interrupted: string;
  readonly unrecorded: string;
  readonly coreReachedRenderer: (type: string) => string;
  readonly replayTooLarge: string;
  readonly legacyNeedsWindow: string;
  readonly hostPresentationNeedsWindow: string;
} = Object.freeze({
  unknownType: (type: string): string => `${type} is not available here.`,
  missingGrant: 'App Advisor is not allowed to run this action.',
  conflict:
    'This tool call was already used for a different action. Send the action again as a new tool call.',
  interrupted:
    'This action was interrupted or its result has expired. Check the current state before trying again.',
  unrecorded: 'The action could not be recorded, so it was not run. Try again.',
  coreReachedRenderer: (type: string): string =>
    `${type} did not reach its core executor.`,
  replayTooLarge:
    'This action already ran. Its result was too large to keep for a repeat; check the current state.',
  legacyNeedsWindow: `This action runs in the ${BRAND.displayName} window, which is not open. Open the app and try again.`,
  hostPresentationNeedsWindow: `This action opens part of the ${BRAND.displayName} window, which is not open.`,
});

const REPLAY_TEXT_LIMIT = 65_536;

type RecordedText = { [key: string]: CanopyJsonValue; text: string };

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Every action DispatchAction's schema accepts, shared-engine families included. */
export type AppAdvisorDispatchPayload = z.output<
  typeof dispatchActionSchema
>['action'];

function respond(
  response: AppAdvisorActionResponse,
): CanopyInjectedToolTextResult {
  return { text: jsonText(response), isError: response.ok !== true };
}

const TAB_CREATION_ID = z.object({ chatId: z.string().max(256) });

function respondToTabCreation(
  response: AppAdvisorActionResponse,
): CanopyInjectedToolTextResult {
  const result = respond(response);
  if (result.text.length <= REPLAY_TEXT_LIMIT) return result;
  const tab = TAB_CREATION_ID.safeParse(response.result);
  // Keep the creation and first-send receipts when the tab list or UI
  // envelope would take the result over the ledger's replay limit.
  return respond({
    requestId: response.requestId,
    ok: response.ok,
    ...(tab.success ? { result: { chatId: tab.data.chatId, tabs: null } } : {}),
    ...(response.error
      ? {
          error: {
            code: response.error.code,
            message: response.error.message.slice(0, 4096),
            retryable: response.error.retryable,
          },
        }
      : {}),
  });
}

const RETRYABLE_TAB_CREATION = z.object({
  ok: z.literal(false),
  error: z.object({ retryable: z.literal(true) }),
});
const INTERRUPTED_TAB_CREATION = z.object({
  ok: z.literal(false),
  error: z.union([
    z.object({ code: z.literal('timeout') }),
    z.object({
      code: z.literal('execution_failed'),
      message: z.enum([
        APP_ADVISOR_CANCELLED_MESSAGE,
        PIPELINE_ASSISTANT_CREATION_UNCONFIRMED_MESSAGE,
      ]),
      retryable: z.literal(false).optional(),
    }),
  ]),
});

/** A canonical chat ID that can be found from the original attempt after a lost reply. */
function workflowAssistantCreationTabId(key: string): string {
  const hash = createHash('sha256')
    .update('workflow-assistant-tab\0')
    .update(key)
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function recorded(result: CanopyInjectedToolTextResult): RecordedText {
  return {
    text: result.text,
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  };
}

function settledActionText(
  outcome: AdvisorActionRunOutcome<RecordedText> | null,
): RecordedText | undefined {
  return outcome?.status === 'ran' ||
    outcome?.status === 'replayed' ||
    outcome?.status === 'joined'
    ? outcome.result
    : undefined;
}

function decodeTextResult(outcome: unknown): RecordedText | null {
  if (typeof outcome !== 'object' || outcome === null) return null;
  const keys = Object.keys(outcome);
  if (keys.some((key) => key !== 'text' && key !== 'isError')) return null;
  if (!('text' in outcome) || typeof outcome.text !== 'string') return null;
  if ('isError' in outcome) {
    if (typeof outcome.isError !== 'boolean') return null;
    return { text: outcome.text, isError: outcome.isError };
  }
  return { text: outcome.text };
}

function toolResult(result: RecordedText): CanopyInjectedToolTextResult {
  return {
    text: result.text,
    ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
  };
}

/** The renderer read a workflow file from any absolute path, with these limits. */
async function readPipelineYamlFile(yamlFilePath: string): Promise<string> {
  validateAbsolutePath(yamlFilePath, 'yamlFilePath');
  const file = await readLocalFileContent(yamlFilePath);
  if (file.truncated)
    throw new Error(
      `Pipeline YAML file ${yamlFilePath} exceeds the readable file size limit.`,
    );
  if (file.kind !== 'text' && file.kind !== 'markdown')
    throw new Error(
      `Pipeline YAML file ${yamlFilePath} is not a supported text file.`,
    );
  return file.content;
}

/**
 * The resource executor's action and scope. Workflow files and an explicit
 * task are resolved here as the renderer resolved them, so the executor sees
 * inline YAML and the target worktree; the advisor stays the author.
 */
async function resourceDispatch(
  action: AgentResourceAction,
  target: { projectId?: string; worktreeId?: string },
  runtime: AppAdvisorToolRuntime,
): Promise<{
  action: AgentResourceAction;
  runtime: AgentResourceActionRuntime;
}> {
  const destination = runtime.watcherDestination;
  const getWindow = (): BrowserWindow | null =>
    runtime.appAdvisorPipelineWindow?.() ?? null;
  let resourceAction = action;
  if (action.type === 'pipeline.create' || action.type === 'pipeline.update')
    resourceAction =
      action.rawYaml !== undefined
        ? { ...action, yamlFilePath: undefined }
        : action.yamlFilePath !== undefined
          ? {
              ...action,
              yamlFilePath: undefined,
              rawYaml: await readPipelineYamlFile(action.yamlFilePath),
            }
          : action;
  if (
    target.projectId &&
    target.worktreeId &&
    !isBotProjectId(target.projectId)
  ) {
    validateId(target.projectId, 'projectId');
    validateId(target.worktreeId, 'worktreeId');
    return {
      action: resourceAction,
      runtime: {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: destination.chatId,
        cwd: resolveWorktreeCwd(target.projectId, target.worktreeId),
        executionScope: 'worktree',
        getWindow,
        authorChat: {
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
        },
      },
    };
  }
  return {
    action: resourceAction,
    runtime: {
      projectId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatId: destination.chatId,
      // The chat's own home: a custom Bot's, or the Orchestrator home.
      cwd: getBotHomeDirForProjectId(destination.projectId),
      executionScope: 'directory',
      definitionScope: {},
      getWindow,
    },
  };
}

/**
 * Where an Orchestrator `shared_artifact.publish` resolves its source: the
 * task the call named (its worktree's files), only in a project this chat
 * is authorized for, or this chat itself (a visual it showed, or a file in
 * its Bot or Orchestrator home). The chat id is always this turn's, so a
 * visual resolves only in the chat that showed it. Any failure is a typed
 * refusal, never a throw out of the router.
 */
async function sharedArtifactDispatch(
  action: AppAdvisorSharedArtifactAction,
  runtime: AppAdvisorToolRuntime,
): Promise<
  | {
      readonly action: SharedArtifactAction;
      readonly runtime: AppAdvisorToolRuntime;
    }
  | { readonly error: string }
> {
  const destination = runtime.watcherDestination;
  if (action.type === 'shared_artifact.list_audiences')
    return { action, runtime };
  const { projectId, worktreeId: taskReference, ...shared } = action;
  const scoped = (scope: {
    projectId: string;
    worktreeId: string;
    cwd: string;
  }): {
    readonly action: SharedArtifactAction;
    readonly runtime: AppAdvisorToolRuntime;
  } => ({
    action: shared,
    runtime: {
      ...runtime,
      sharedArtifactSourceScope: { ...scope, chatId: destination.chatId },
    },
  });
  try {
    if (projectId === undefined || taskReference === undefined)
      return scoped({
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        cwd: getBotHomeDirForProjectId(destination.projectId),
      });
    validateId(projectId, 'projectId');
    if (isBotProjectId(projectId))
      return {
        error:
          'Orchestrator and Bot ids do not identify a task. Name a real task, or omit projectId and worktreeId to publish from this chat.',
      };
    // The task's ID, name or UUID, as projects.* and pipeline.run take it,
    // resolved only for a project this chat may reach.
    const caller = { kind: 'app_advisor' as const, chatId: destination.chatId };
    await requireAuthorizedProject(projectId, caller);
    const worktreeId = await canonicalProjectTaskId(
      projectId,
      taskReference,
      caller,
    );
    validateId(worktreeId, 'worktreeId');
    return scoped({
      projectId,
      worktreeId,
      cwd: resolveWorktreeCwd(projectId, worktreeId),
    });
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'That task is not one this chat can publish from.',
    };
  }
}

/** Whether this chat is driven from another computer, whose window serves it (D15). */
function remoteRouted(
  action: AppAdvisorDispatchPayload,
  requestId: string,
  runtime: AppAdvisorToolRuntime,
): boolean {
  const parsed = appAdvisorActionSchema.safeParse(action);
  if (!parsed.success) return false;
  const destination = runtime.watcherDestination;
  return (
    routeRendererToolRequest({
      kind: 'dispatch_action',
      requestId,
      action: parsed.data,
      originWorktreeId: destination.worktreeId,
      originProjectId: destination.projectId,
      originChatTabId: destination.chatId,
    }) !== null
  );
}

async function readRecoveredWorkflowAssistantCreation(
  route: AppAdvisorWorkflowAssistantRoute | undefined,
  readContext: ReadAppAdvisorPipelineAssistantContext | undefined,
  originChatId: string,
  chatId: string,
  requestId: string,
  hasInitialMessage: boolean,
): Promise<AppAdvisorActionResponse | undefined> {
  if (!route || !readContext) return undefined;
  try {
    const { mainAdvisorChatReadHost } =
      await import('./advisor-chat-read-host');
    const reads = mainAdvisorChatReadHost({
      chatId: originChatId,
      readUiState: () => Promise.resolve(null),
      readPipelineAssistantContext: async () => {
        const context = await readContext();
        if (
          context?.ownerKey === route.ownerKey &&
          context.selectionRevision === route.selectionRevision &&
          context.routeKey === route.routeKey &&
          context.displayedScopeId === route.displayedScopeId
        )
          return context;
        return undefined;
      },
    });
    const target = await reads.pipelineAssistantScope();
    const state = await reads.readTabs(target.projectId, target.worktreeId);
    if (
      !state?.tabs.some((tab) => tab.id === chatId) ||
      !target.isCurrent?.() ||
      (target.isRouteCurrent && !(await target.isRouteCurrent()))
    )
      return undefined;
    if (!hasInitialMessage)
      return { requestId, ok: true, result: { chatId, tabs: null } };
    // The canonical tab proves creation, but cannot prove send delivery.
    return {
      requestId,
      ok: false,
      error: {
        code: 'execution_failed',
        message:
          'The chat was created. Check it before resending the initial message.',
        retryable: false,
      },
      result: { chatId },
    };
  } catch {
    // A failed canonical read leaves the original creation outcome uncertain.
    return undefined;
  }
}

/** D12: worktree-chat.open_tab with a chatId is pure presentation. */
function isPresentationDispatch(
  disposition: AppAdvisorActionDisposition,
  action: { readonly type: string; readonly chatId?: unknown },
): boolean {
  return (
    disposition.kind === 'presentation' ||
    (disposition.kind === 'core' &&
      disposition.access === 'write' &&
      disposition.presentationWhenChatId === true &&
      action.type === 'worktree-chat.open_tab' &&
      Boolean(action.chatId))
  );
}

/** A core or legacy write: the dispositions the action-runs ledger records. */
function isLedgerWrite(
  disposition: AppAdvisorActionDisposition,
): disposition is Extract<
  AppAdvisorActionDisposition,
  { kind: 'core' | 'legacy'; access: 'write' }
> {
  return (
    (disposition.kind === 'core' || disposition.kind === 'legacy') &&
    disposition.access === 'write'
  );
}

/**
 * Whether a dispatched action runs through the action-runs ledger, keyed by
 * its chat and toolUseId, so a re-delivered call joins the first run's
 * replay instead of running again. RunApprovedAction (CAN-10157) lets the
 * same toolUseId claim a grant twice only for these actions.
 */
export function isLedgerRecordedAppAdvisorAction(action: {
  readonly type: string;
  readonly chatId?: unknown;
}): boolean {
  const disposition = appAdvisorActionDisposition(action.type);
  return (
    disposition !== undefined &&
    !isPresentationDispatch(disposition, action) &&
    isLedgerWrite(disposition)
  );
}

function defaultRuns(): AdvisorActionRuns | null {
  return getActiveDesktopRuntimeIfAccepting()?.appAdvisorActions ?? null;
}

/** D3: the one entry for DispatchAction after its schema parse. Never throws for a refused action. */
export async function routeAppAdvisorAction(
  action: AppAdvisorDispatchPayload,
  runtime: AppAdvisorToolRuntime,
  call: AppAdvisorActionCall,
  deps?: { runs?: () => AdvisorActionRuns | null },
): Promise<CanopyInjectedToolTextResult> {
  const requestId = call.toolUseId ?? randomUUID();
  const signal = call.context?.signal;
  const disposition = appAdvisorActionDisposition(action.type);
  if (!disposition)
    return respond({
      requestId,
      ok: false,
      error: {
        code: 'unsupported_action',
        message: APP_ADVISOR_ACTION_TEXTS.unknownType(action.type),
      },
    });

  const presentation = isPresentationDispatch(disposition, action);

  // CAN-10533: the host's own window actions (Settings, dialogs) follow the
  // same rule as presentation actions: a turn the person didn't start never
  // changes their window.
  if (
    disposition.kind === 'host_presentation' &&
    heldBackForBackgroundTurn(action.type, runtime.watcherDestination)
  )
    return respond(presentationDeferredResponse(requestId));

  // D11: renderer-only and window-opening actions need the main window's
  // lease (or a remote route); without one they answer before any receipt.
  if (
    !presentation &&
    (disposition.kind === 'legacy' || disposition.kind === 'host_presentation')
  ) {
    const bound = (
      call.context?.interfaceTools ?? (await runtime.boundInterfaceTools())
    ).includes('ui.app_advisor.present');
    if (!bound && !remoteRouted(action, requestId, runtime))
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'surface_unavailable',
          message:
            disposition.kind === 'legacy'
              ? APP_ADVISOR_ACTION_TEXTS.legacyNeedsWindow
              : APP_ADVISOR_ACTION_TEXTS.hostPresentationNeedsWindow,
          retryable: true,
        },
      });
  }

  let workflowAssistantRoute: AppAdvisorWorkflowAssistantRoute | undefined;
  let readWorkflowAssistantContext:
    | ReadAppAdvisorPipelineAssistantContext
    | undefined;
  if (action.type === 'pipeline-assistant-chat.create_tab') {
    const bound = (
      call.context?.interfaceTools ?? (await runtime.boundInterfaceTools())
    ).includes('ui.get_current_ui_state');
    readWorkflowAssistantContext = async (): Promise<
      AppAdvisorPipelineAssistantContext | undefined
    > =>
      (
        await runtime.requestUiStateForTool({
          bound,
          ...(signal ? { signal } : {}),
        })
      ).pipelineAssistantContext;
    const context = await readWorkflowAssistantContext();
    if (
      !context?.routeKey ||
      !context.displayedScopeId ||
      context.routeKey === 'library'
    )
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'surface_unavailable',
          message:
            'Open a workflow in the editor before creating an assistant tab.',
          retryable: true,
        },
      });
    workflowAssistantRoute = {
      ownerKey: context.ownerKey,
      selectionRevision: context.selectionRevision,
      routeKey: context.routeKey,
      ...(context.displayedScopeId
        ? { displayedScopeId: context.displayedScopeId }
        : {}),
    };
  }

  // CAN-6008 (CAN-4133 N2): credential and remote-access actions run in main
  // only while this session binds the presentation tool and this computer's
  // own main window serves it. A headless turn, a chat a connected computer
  // drives, or that computer's window lease (CAN-5823) never satisfies it.
  if (disposition.kind === 'core' && disposition.requiresInterface === true) {
    const bound = (
      call.context?.interfaceTools ?? (await runtime.boundInterfaceTools())
    ).includes('ui.app_advisor.present');
    if (!bound || !localMainWindowServes(runtime.watcherDestination.chatId))
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'surface_unavailable',
          message: APP_ADVISOR_ACTION_TEXTS.legacyNeedsWindow,
          retryable: true,
        },
      });
  }

  const execute = async (
    rendererRequestId = requestId,
    creationTabId?: string,
    onLateResponse?: (response: AppAdvisorActionResponse) => Promise<void>,
  ): Promise<CanopyInjectedToolTextResult> => {
    if (
      action.type === 'cloud_chats.list' ||
      action.type === 'cloud_chats.open'
    ) {
      const response = await dispatchDesktopCloudChats(action, runtime, {
        requestId,
        ...(call.expectedUiRevision !== undefined
          ? { expectedUiRevision: call.expectedUiRevision }
          : {}),
        ...(call.context?.interfaceTools
          ? { boundTools: call.context.interfaceTools }
          : {}),
        ...(signal ? { signal } : {}),
      });
      return { text: jsonText(response), isError: response.ok !== true };
    }
    if (
      action.type === 'slack_thread.read' ||
      action.type === 'slack_thread.open_file'
    ) {
      // CAN-7749: the tab comes from the turn, never the model. This is the
      // only Orchestrator branch that returns an image; every other branch
      // stays text only.
      const destination = runtime.watcherDestination;
      const imageBudgetBytes = call.context?.imageBudgetBytes;
      const { toolImageDataUrl, ...response } =
        await dispatchDesktopSlackThread(action, {
          requestId,
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
          chatId: destination.chatId,
          ...(imageBudgetBytes !== undefined ? { imageBudgetBytes } : {}),
          ...(signal ? { signal } : {}),
        });
      return {
        text: jsonText(response),
        isError: response.ok !== true,
        ...(toolImageDataUrl ? { imageDataUrl: toolImageDataUrl } : {}),
      };
    }
    if (action.type === 'conversation.read') {
      // CAN-9004: the tab and its channel come from the turn, never the model.
      const destination = runtime.watcherDestination;
      const response = await dispatchDesktopConversation(action, {
        requestId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        ...(signal ? { signal } : {}),
      });
      return { text: jsonText(response), isError: response.ok !== true };
    }
    if (presentation) {
      const presented = appAdvisorActionSchema.safeParse(action);
      if (!presented.success)
        return respond({
          requestId,
          ok: false,
          error: {
            code: 'unsupported_action',
            message: APP_ADVISOR_ACTION_TEXTS.unknownType(action.type),
          },
        });
      return respond(
        await presentAppAdvisorAction({
          action: presented.data,
          requestId,
          ...(call.expectedUiRevision !== undefined
            ? { expectedUiRevision: call.expectedUiRevision }
            : {}),
          destination: runtime.watcherDestination,
          boundTools:
            call.context?.interfaceTools ??
            (await runtime.boundInterfaceTools()),
          ...(signal ? { signal } : {}),
        }),
      );
    }
    // Shared-family actions run through the shared engine in main, without
    // a renderer round trip.
    if (
      action.type === 'installed_items.list_status' ||
      action.type === 'installed_items.set_status' ||
      action.type === 'installed_items.uninstall' ||
      action.type === 'installed_items.list_mcp_removals' ||
      action.type === 'installed_items.inspect_mcp_removal' ||
      action.type === 'installed_items.force_mcp_removal' ||
      action.type === 'experiments.get_choice' ||
      action.type === 'experiments.set_enabled' ||
      action.type === 'inventory_sync.get_state' ||
      action.type === 'inventory_sync.set_enabled' ||
      action.type === 'remote_control.open_dialog' ||
      action.type === 'remote_control.close_dialog' ||
      action.type === 'settings.open' ||
      action.type === 'settings.ai_gateway.get' ||
      action.type === 'settings.ai_gateway.connect' ||
      action.type === 'settings.ai_gateway.update' ||
      action.type === 'pipeline.history'
    )
      return executeDesktopAgentActionTool(
        'dispatch_action',
        { action },
        runtime,
        call.context,
      );
    if (
      action.type === 'shared_artifact.publish' ||
      action.type === 'shared_artifact.list_audiences'
    ) {
      const dispatch = await sharedArtifactDispatch(action, runtime);
      if ('error' in dispatch)
        return {
          text: jsonText({
            requestId: call.toolUseId,
            ok: false,
            error: { code: 'invalid_target', message: dispatch.error },
          }),
          isError: true,
        };
      return executeDesktopAgentActionTool(
        'dispatch_action',
        { action: dispatch.action },
        dispatch.runtime,
        call.context,
      );
    }
    if (action.type === 'pipeline.run') {
      const dispatch = appAdvisorPipelineRunDispatch(action, runtime);
      if ('error' in dispatch) {
        return {
          text: jsonText({
            requestId: call.toolUseId,
            ok: false,
            error: { code: 'invalid_target', message: dispatch.error },
          }),
          isError: true,
        };
      }
      return executeDesktopAgentActionTool(
        'dispatch_action',
        { action: dispatch.action },
        dispatch.runtime,
        call.context,
      );
    }
    if (
      !presentation &&
      (disposition.kind === 'core' || disposition.kind === 'host_presentation')
    ) {
      switch (disposition.executor) {
        case 'script-preferences': {
          const scriptPreference =
            scriptPreferencesActionSchema.safeParse(action);
          if (!scriptPreference.success) break;
          const response = await dispatchDesktopScriptPreferences(
            scriptPreference.data,
            runtime,
            call.toolUseId,
            call.expectedUiRevision,
            signal,
          );
          return { text: jsonText(response), isError: response.ok !== true };
        }
        case 'editor-setup': {
          if (action.type !== 'navigation.open_editor_setup') break;
          const response = await dispatchDesktopEditorSetupReview(
            action,
            runtime,
            call.toolUseId,
            call.expectedUiRevision,
            signal,
          );
          return { text: jsonText(response), isError: response.ok !== true };
        }
        case 'resource': {
          const {
            agentResourceActionFailure,
            dispatchAgentResourceAction,
            isAgentResourceAction,
          } = await import('../canopy-tools/resource-actions');
          const target =
            action.type === 'pipeline.duplicate' ||
            action.type === 'pipeline.share'
              ? { projectId: action.projectId, worktreeId: action.worktreeId }
              : {};
          if (!isAgentResourceAction(action)) break;
          let resolved: Awaited<ReturnType<typeof resourceDispatch>>;
          try {
            resolved = await resourceDispatch(action, target, runtime);
          } catch (cause) {
            return respond({ ...agentResourceActionFailure(cause), requestId });
          }
          const response = await dispatchAgentResourceAction(resolved.action, {
            ...resolved.runtime,
            ...(signal ? { signal } : {}),
          });
          return respond({ ...response, requestId });
        }
        case 'settings-surface': {
          // CAN-6008 B1: the mounted Settings surface takes the operation
          // through the main window's lease, as the window's own event did.
          const surfaceAction = appAdvisorActionSchema.safeParse(action);
          if (!surfaceAction.success) break;
          return respond(
            await presentAppAdvisorAction({
              action: surfaceAction.data,
              requestId,
              ...(call.expectedUiRevision !== undefined
                ? { expectedUiRevision: call.expectedUiRevision }
                : {}),
              destination: runtime.watcherDestination,
              boundTools:
                call.context?.interfaceTools ??
                (await runtime.boundInterfaceTools()),
              surfaceRequest: true,
              ...(signal ? { signal } : {}),
            }),
          );
        }
        case 'shared-engine':
          break;
        default:
          return respond(
            await runtime.dispatchRendererAction(
              action,
              undefined,
              requestId,
              signal,
            ),
          );
      }
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'unsupported_action',
          message: APP_ADVISOR_ACTION_TEXTS.unknownType(action.type),
        },
      });
    }
    if (action.type === 'pipeline.list')
      return respond(
        await dispatchAppAdvisorPipelineList(
          action,
          {
            projectId: runtime.watcherDestination.projectId,
            worktreeId: runtime.watcherDestination.worktreeId,
            chatId: runtime.watcherDestination.chatId,
          },
          (listed) =>
            runtime.dispatchRendererAction(
              listed,
              call.expectedUiRevision,
              requestId,
              signal,
            ),
        ),
      );
    const workflowRouteArgs: [
      AppAdvisorWorkflowAssistantRoute?,
      ((response: AppAdvisorActionResponse) => Promise<void>)?,
    ] = workflowAssistantRoute
      ? [{ ...workflowAssistantRoute, creationTabId }, onLateResponse]
      : [];
    const response = await runtime.dispatchRendererAction(
      action,
      call.expectedUiRevision,
      rendererRequestId,
      signal,
      ...workflowRouteArgs,
    );
    if (action.type === 'pipeline-assistant-chat.create_tab') {
      if (!response.ok && response.error?.code === 'timeout')
        return respondToTabCreation({
          ...response,
          requestId,
          error: {
            code: 'timeout',
            message: PIPELINE_ASSISTANT_CREATION_UNCONFIRMED_MESSAGE,
            retryable: false,
          },
        });
      return respondToTabCreation({ ...response, requestId });
    }
    return respond({ ...response, requestId });
  };

  if (presentation || !isLedgerWrite(disposition)) return execute();

  const destination = runtime.watcherDestination;
  const caller = appAdvisorActionCaller(destination.chatId);
  if (missingAppAdvisorGrants(caller, disposition.grants).length > 0)
    return respond({
      requestId,
      ok: false,
      error: {
        code: 'missing_capability',
        message: APP_ADVISOR_ACTION_TEXTS.missingGrant,
      },
    });
  const unrecordedResponse = respond({
    requestId,
    ok: false,
    error: {
      code: 'execution_failed',
      message: APP_ADVISOR_ACTION_TEXTS.unrecorded,
      retryable: true,
    },
  });
  const runs = (deps?.runs ?? defaultRuns)();
  if (!runs) return unrecordedResponse;
  const idempotencyKey = call.toolUseId
    ? `app-advisor-action:${destination.chatId}:${call.toolUseId}`
    : `app-advisor-action:${destination.chatId}:untracked:${randomUUID()}`;
  const runRequest = (
    key: string,
    rendererRequestId: string,
  ): AdvisorActionRunRequest<RecordedText> => ({
    caller,
    idempotencyKey: key,
    fingerprintInput: {
      type: action.type,
      action: z.json().parse(JSON.parse(JSON.stringify(action))),
      expectedUiRevision: call.expectedUiRevision ?? null,
      ...(workflowAssistantRoute
        ? {
            workflowAssistantScope: {
              ownerKey: workflowAssistantRoute.ownerKey,
              scopeId: workflowAssistantRoute.displayedScopeId ?? 'library',
            },
          }
        : {}),
    },
    scope: {
      workspaceId: destination.projectId,
      worktreeId: destination.worktreeId,
      chatId: destination.chatId,
    },
    actionType: action.type,
    decode: decodeTextResult,
    effect: async () => {
      if (!workflowAssistantRoute)
        return recorded(await execute(rendererRequestId));
      const tabId = workflowAssistantCreationTabId(key);
      return recorded(
        await execute(rendererRequestId, tabId, async (response) => {
          if (!INTERRUPTED_TAB_CREATION.safeParse(response).success)
            await recordCreationReceipt(
              definitiveRequest(tabId, rendererRequestId),
              response,
            );
        }),
      );
    },
    storeAs: (result) =>
      result.text.length <= REPLAY_TEXT_LIMIT
        ? result
        : {
            text: APP_ADVISOR_ACTION_TEXTS.replayTooLarge,
            ...(result.isError === true ? { isError: true } : {}),
          },
  });
  const definitiveRequest = (
    tabId: string,
    rendererRequestId: string,
  ): AdvisorActionRunRequest<RecordedText> =>
    runRequest(`app-advisor-tab-create-definitive:${tabId}`, rendererRequestId);
  const recordCreationReceipt = async (
    request: AdvisorActionRunRequest<RecordedText>,
    response: AppAdvisorActionResponse,
  ): Promise<RecordedText | undefined> => {
    const receipt = recorded(
      respondToTabCreation({
        requestId,
        ok: response.ok,
        result: response.result,
        error: response.error,
      }),
    );
    return settledActionText(
      await runs.run({ ...request, effect: () => Promise.resolve(receipt) }),
    );
  };
  const reconcileCreation = async (
    key: string,
    rendererRequestId: string,
  ): Promise<RecordedText | undefined> => {
    // A snapshot proves tab creation alone. Keep its receipt as a fallback
    // so a later renderer reply can durably settle the first send.
    const tabId = workflowAssistantCreationTabId(key);
    const definitive = definitiveRequest(tabId, rendererRequestId);
    const finalReceipt = settledActionText(await runs.lookup(definitive));
    if (finalReceipt) return finalReceipt;

    const readLate = (): AppAdvisorActionResponse | undefined => {
      const response = readCompletedAppAdvisorRendererTool(
        rendererRequestId,
        destination.chatId,
      );
      return response && !INTERRUPTED_TAB_CREATION.safeParse(response).success
        ? response
        : undefined;
    };
    const late = readLate();
    if (late) return recordCreationReceipt(definitive, late);

    // This key also holds the reconciliation receipts from earlier builds.
    const provisional = runRequest(
      `app-advisor-tab-create-reconciled:${tabId}`,
      rendererRequestId,
    );
    const prior = settledActionText(await runs.lookup(provisional));
    const recovered = prior
      ? undefined
      : await readRecoveredWorkflowAssistantCreation(
          workflowAssistantRoute,
          readWorkflowAssistantContext,
          destination.chatId,
          tabId,
          requestId,
          action.type === 'pipeline-assistant-chat.create_tab' &&
            Boolean(action.initialMessage?.trim()),
        );
    const completedDuringRead = readLate();
    if (completedDuringRead)
      return recordCreationReceipt(definitive, completedDuringRead);

    const fallback = recovered
      ? await recordCreationReceipt(provisional, recovered)
      : prior;
    // A concurrent replay can have recorded the definitive reply and its
    // cache entry can already be gone by the time the snapshot is recorded.
    return settledActionText(await runs.lookup(definitive)) ?? fallback;
  };

  let rendererRequestId = requestId;
  let attemptKey = idempotencyKey;
  let outcome = await runs.run(runRequest(attemptKey, rendererRequestId));
  // Recover a committed tab before returning an interrupted attempt, even
  // on its first call. Only a replay can start a retry.
  for (
    let attempt = 1;
    action.type === 'pipeline-assistant-chat.create_tab' &&
    signal?.aborted !== true &&
    (outcome.status === 'ran' ||
      outcome.status === 'joined' ||
      outcome.status === 'replayed') &&
    outcome.result.text.startsWith('{');
    attempt++
  ) {
    const response: unknown = JSON.parse(outcome.result.text);
    const interrupted = INTERRUPTED_TAB_CREATION.safeParse(response).success;
    const reconciled = interrupted
      ? await reconcileCreation(attemptKey, rendererRequestId)
      : undefined;
    const canRetry = RETRYABLE_TAB_CREATION.safeParse(
      reconciled?.text.startsWith('{') ? JSON.parse(reconciled.text) : response,
    ).success;
    if (reconciled && (!canRetry || outcome.status !== 'replayed'))
      return toolResult(reconciled);
    if (outcome.status !== 'replayed' || (!canRetry && !interrupted)) break;

    attemptKey = `app-advisor-tab-create-retry:${destination.chatId}:${requestId}:${attempt}`;
    rendererRequestId = createHash('sha256').update(attemptKey).digest('hex');
    const next = runRequest(attemptKey, rendererRequestId);
    // An already-admitted retry remains readable even if the previous
    // attempt's receipt was never reconciled.
    const admitRetry = canRetry && !signal?.aborted;
    const nextOutcome = admitRetry
      ? await runs.run(next)
      : await runs.lookup(next);
    if (!nextOutcome || (!admitRetry && nextOutcome.status === 'unavailable'))
      break;
    outcome = nextOutcome;
  }
  switch (outcome.status) {
    case 'ran':
    case 'replayed':
    case 'joined':
      return toolResult(outcome.result);
    case 'conflict':
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'idempotency_conflict',
          message: APP_ADVISOR_ACTION_TEXTS.conflict,
          retryable: false,
        },
      });
    case 'interrupted':
    case 'expired':
      return respond({
        requestId,
        ok: false,
        error: {
          code: 'execution_failed',
          message: APP_ADVISOR_ACTION_TEXTS.interrupted,
          retryable: false,
        },
      });
    case 'unavailable':
      return unrecordedResponse;
  }
}
