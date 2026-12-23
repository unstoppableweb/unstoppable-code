import { getWorkflowChatRegistry } from '../pipeline-editor/workflow-chat-registry';
import { createWorkflowArchiveRoute } from '../canopy-runtime/daemon-chat-scope-workflow-archive-route';
import {
  daemonSession,
  resolveChatScopeRoute,
} from '../canopy-runtime/daemon-chat-scope-route';
import { archiveWorkflowLibraryInDaemon } from '../pipeline-editor/workflow-library-archive';
import {
  getWorkflowAttachmentStore,
  WorkflowSourceAttachmentUnavailableError,
} from '../pipeline-editor/workflow-attachments';
import { WorkflowChatScopeAccessError } from '../pipeline-editor/workflow-scope-access';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { WebContents } from 'electron';
import { BRAND } from '@canopy/brand/current';
import type { InterfaceToolOutcome } from '@canopy/core-runtime/node/client';
import {
  IPC_CHANNELS,
  type AcknowledgeWorkflowDraftReconciliationResult,
  type PipelineEditorRendererToolRequest,
  type PipelineEditorRendererToolResponse,
  type PipelineEditorSaveSnapshot,
  type PipelineEditorSaveTarget,
  type ResolveWorkflowChatScopeResult,
} from '@canopy/desktop-shared/types';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';
import { resolveWorkflowChatScopeForRenderer } from '../pipeline-editor/workflow-scope-resolution';
import { acknowledgeWorkflowDraftReconciliationForRenderer } from '../pipeline-editor/workflow-draft-reconciliation';

/*
 * The Pipeline Editor's renderer tools reach the main window only through its
 * interface lease (CAN-5822): calls go out on `pipeline-editor:tool-request`
 * and replies come back on `pipeline-editor:tool-response`, where the lease
 * claims them before anything else sees them.
 */

let interfaceToolReplyHandler:
  | ((
      senderWebContentsId: number,
      response: unknown,
    ) => 'claimed' | 'not_claimed')
  | null = null;

/** Replies to lease-delivered calls are claimed before they are ignored. */
export function setPipelineEditorInterfaceToolReplyHandler(
  handler: typeof interfaceToolReplyHandler,
): void {
  interfaceToolReplyHandler = handler;
}

/** Deliver one lease-bound call to its renderer. */
export function sendPipelineEditorInterfaceToolRequest(
  webContents: WebContents,
  request: PipelineEditorRendererToolRequest,
): boolean {
  if (webContents.isDestroyed()) return false;
  webContents.send(IPC_CHANNELS.pipelineEditorToolRequest, request);
  return true;
}

export function pipelineEditorTimeoutResponse(
  requestId: string,
): PipelineEditorRendererToolResponse {
  return {
    requestId,
    ok: false,
    error: 'Timed out waiting for the Pipeline Editor renderer bridge.',
  };
}

export function pipelineEditorSurfaceUnavailableResponse(
  requestId: string,
): PipelineEditorRendererToolResponse {
  return {
    requestId,
    ok: false,
    error: `The main ${BRAND.displayName} window Pipeline Editor renderer bridge is unavailable.`,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PIPELINE_SOURCES: ReadonlySet<string> = new Set([
  'bundled',
  'user',
  'curated',
  'project',
  'shared',
]);

function isValidId(value: unknown): value is string {
  try {
    validateId(value, 'id');
    return true;
  } catch {
    return false;
  }
}

function parseTarget(value: unknown): PipelineEditorSaveTarget | null {
  if (!isRecord(value)) return null;
  const { persistedId, draftKey, source, revision, sharedRemoteId } = value;
  if (
    (persistedId !== undefined && typeof persistedId !== 'string') ||
    (draftKey !== undefined &&
      (!isValidId(draftKey) || draftKey.length > 128)) ||
    (revision !== undefined &&
      (!Number.isSafeInteger(revision) ||
        typeof revision !== 'number' ||
        revision < 0)) ||
    (sharedRemoteId !== undefined && !isValidId(sharedRemoteId)) ||
    // The ids a save writes under: a stored user pipeline's, or a share's.
    (persistedId !== undefined &&
      (source === 'user' || source === undefined) &&
      !isValidId(persistedId))
  )
    return null;
  const target: PipelineEditorSaveTarget = {};
  if (persistedId !== undefined) target.persistedId = persistedId;
  if (draftKey !== undefined) target.draftKey = draftKey;
  if (source !== undefined) {
    if (!isPipelineSource(source)) return null;
    target.source = source;
  }
  if (revision !== undefined) target.revision = revision;
  if (sharedRemoteId !== undefined) target.sharedRemoteId = sharedRemoteId;
  return target;
}

function isPipelineSource(
  value: unknown,
): value is NonNullable<PipelineEditorSaveTarget['source']> {
  return typeof value === 'string' && PIPELINE_SOURCES.has(value);
}

function parseSnapshot(value: unknown): PipelineEditorSaveSnapshot | null {
  if (!isRecord(value) || !isValidId(value.id)) return null;
  const target = parseTarget(value.target);
  if (!target) return null;
  try {
    // The same shape check every stored pipeline document passes.
    const pipeline = parsePipelineText(
      JSON.stringify({ pipeline: value.pipeline }),
    );
    return { id: value.id, target, pipeline };
  } catch {
    return null;
  }
}

/**
 * The fields of a renderer reply the tool results carry, in the order they
 * always have. Null for a reply that is not one.
 */
export function parsePipelineEditorRendererToolResponse(
  value: unknown,
): PipelineEditorRendererToolResponse | null {
  if (
    !isRecord(value) ||
    typeof value.requestId !== 'string' ||
    value.requestId.length === 0 ||
    typeof value.ok !== 'boolean'
  )
    return null;
  const response: PipelineEditorRendererToolResponse = {
    requestId: value.requestId,
    ok: value.ok,
  };
  if (typeof value.originChatId === 'string')
    response.originChatId = value.originChatId;
  if (typeof value.error === 'string') response.error = value.error;
  if (typeof value.pipelineYaml === 'string')
    response.pipelineYaml = value.pipelineYaml;
  if (typeof value.isDirty === 'boolean') response.isDirty = value.isDirty;
  if (Array.isArray(value.validation)) response.validation = value.validation;
  if (typeof value.readonly === 'boolean') response.readonly = value.readonly;
  if (Array.isArray(value.pipelines)) response.pipelines = value.pipelines;
  if (value.snapshot !== undefined) {
    const snapshot = parseSnapshot(value.snapshot);
    if (!snapshot) return null;
    response.snapshot = snapshot;
  }
  return response;
}

/** Today's response shapes for a lease-bound call's outcome (CAN-5822 D9). */
export function pipelineEditorOutcomeToResponse(
  outcome: InterfaceToolOutcome,
  requestId: string,
): PipelineEditorRendererToolResponse {
  if (outcome.ok) {
    const response = parsePipelineEditorRendererToolResponse(outcome.reply);
    return response
      ? { ...response, requestId }
      : {
          requestId,
          ok: false,
          error: 'The window returned an invalid result.',
        };
  }
  switch (outcome.error.kind) {
    case 'capability_unavailable':
    case 'unavailable':
    case 'resource_exhausted':
      return pipelineEditorSurfaceUnavailableResponse(requestId);
    case 'deadline_exceeded':
      return pipelineEditorTimeoutResponse(requestId);
    case 'cancelled':
      return { requestId, ok: false, error: 'The tool call was cancelled.' };
    default:
      return {
        requestId,
        ok: false,
        error: 'The window returned an invalid result.',
      };
  }
}

const libraryArchiveCopies = new Map<string, Promise<void>>();

async function migrateLibraryArchive(owner: WorkspaceContext): Promise<void> {
  const ownerKey = serializeWorkspaceContext(owner);
  const previous = libraryArchiveCopies.get(ownerKey);
  if (previous) return previous;
  const copy = (async (): Promise<void> => {
    const registry = getWorkflowChatRegistry();
    const source = await registry.getActiveLibraryScope(owner);
    if (!source) return;
    // CAN-6995: under the daemon route Electron main builds no chat state
    // service, so core-daemon writes the archive and main keeps its registry
    // and attachment blobs; in process the chat state service copies it.
    const archiveRoute = createWorkflowArchiveRoute({
      route: resolveChatScopeRoute(),
      session: daemonSession,
    });
    if (archiveRoute.isDaemon()) {
      await archiveWorkflowLibraryInDaemon(source.scopeId, {
        route: archiveRoute,
        registry,
        attachments: getWorkflowAttachmentStore(),
        isSourceUnavailable: (
          error,
        ): error is WorkflowSourceAttachmentUnavailableError =>
          error instanceof WorkflowSourceAttachmentUnavailableError,
        accessError: () => new WorkflowChatScopeAccessError(),
      });
    } else {
      const { getChatStateService } =
        await import('../services/chat-state-service');
      await getChatStateService().copyWorkflowLibraryArchive(source.scopeId);
    }
    await registry.retireWorkflowChatScope(source.scopeId);
  })();
  libraryArchiveCopies.set(ownerKey, copy);
  try {
    await copy;
  } finally {
    libraryArchiveCopies.delete(ownerKey);
  }
}

export function registerPipelineEditorHandlers(): void {
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.pipelineEditorToolResponse,
    (event, value) => {
      // Nothing else waits on these replies: an unclaimed one is late or stray.
      interfaceToolReplyHandler?.(event.sender.id, value);
    },
  );
  registerIpcHandler<[unknown], ResolveWorkflowChatScopeResult>(
    IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope,
    (_event, value) =>
      resolveWorkflowChatScopeForRenderer(
        value,
        undefined,
        undefined,
        migrateLibraryArchive,
      ),
  );
  registerIpcHandler<[unknown], AcknowledgeWorkflowDraftReconciliationResult>(
    IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
    (_event, value) => acknowledgeWorkflowDraftReconciliationForRenderer(value),
  );
}
