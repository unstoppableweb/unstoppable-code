import { useEffect, useRef, type JSX } from 'react';
import { hasPendingWorkflowFieldEdits } from '@canopy/ui-app/workflows';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import {
  getRendererToolRequestScopeKey,
  type PipelineEditorRendererToolRequest,
  type PipelineEditorRendererToolResponse,
  type PipelineEditorSaveSnapshot,
  type PipelineEditorValidationIssue,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import { contributeInterfaceTools } from '@/client/interface-tools-client';
import { retitleChatAutomationEntry } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE } from '@/hooks/usePipelineEditor';
import { sharedDetailToPipelineInfo } from '@/lib/pipelineDocument';
import {
  retitleRawYaml,
  serializePipelineToYaml,
  tryParseAndValidateYaml,
} from '@/lib/pipeline-yaml';
import { getDraftValidation } from '@/lib/pipelineEditor';
import {
  usePipelineEditorBridgeStore,
  type PipelineEditorBridgeState,
  type PipelineEditorControllerAdapter,
  type PipelineEditorControllerTarget,
  type PipelineEditorPageController,
} from '@/stores/pipelineEditorBridgeStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  captureWorkflowOwnerSelection,
  resolvePipelineAssistantScope,
  usePipelineAssistantScopeStore,
} from './pipelineAssistantScope';
import {
  recordPromotedWorkflowDraft,
  rememberWorkflowDraftReconciliation,
} from '@/lib/workflows/edit-target';

const READONLY_MESSAGE =
  'This pipeline is read-only — duplicate it to make changes before editing.';
const NO_EDITOR_MESSAGE =
  'No pipeline is open. Open or create a pipeline first, then edit it.';
const NO_PIPELINE_LOADED_MESSAGE =
  'The pipeline editor is still loading. Try again in a moment.';
const NO_PAGE_MESSAGE = 'The Pipelines page is not available.';
const KEPT_EDITING_MESSAGE = 'The person kept editing unsaved changes.';
const OTHER_OWNER_MESSAGE =
  "Another owner is selected, so this chat's tools no longer act on the editor.";
const OTHER_WORKFLOW_EDITOR_MESSAGE =
  "The open pipeline belongs to another workflow's chat, so this chat can't read or change it.";
const PAGE_CONTROLLER_TIMEOUT_MS = 5_000;
const EDITOR_CONTROLLER_TIMEOUT_MS = 5_000;
const BRIDGE_WAIT_INTERVAL_MS = 25;
const MAX_REMEMBERED_SNAPSHOTS = 8;
// Longer than main's save round trip; a save whose report never arrives
// (main restarted, the lease ended) frees the editor's save guard anyway.
const SAVE_HOLD_TIMEOUT_MS = 120_000;
const SAVE_BUSY_MESSAGE = 'Failed to save the pipeline.';

/** The catalog tools this bridge serves on the main window's lease (CAN-5822). */
const PIPELINE_EDITOR_INTERFACE_TOOLS: readonly InterfaceToolName[] = [
  'ui.pipeline_editor.adopt_saved',
  'ui.pipeline_editor.create',
  'ui.pipeline_editor.get_current',
  'ui.pipeline_editor.list',
  'ui.pipeline_editor.open',
  'ui.pipeline_editor.prepare_save',
  'ui.pipeline_editor.set_yaml',
  'ui.pipeline_editor.to_list',
];

interface SnapshotRoute {
  target: PipelineEditorControllerTarget;
  ownerKey: string;
  accountEpoch: number;
  scopeId: string | undefined;
}

/** An active save hold can still apply its snapshot to the originating editor. */
interface HeldSnapshot extends SnapshotRoute {
  kind: 'held';
  /** The editor that handed over the draft; only it may adopt the save. */
  controller: PipelineEditorControllerAdapter;
  owner: ReturnType<typeof captureWorkflowOwnerSelection>;
  /** The loaded row the draft saves over, absent for a new draft. */
  loaded?: { id: string; source: PipelineInfo['source'] };
  pipeline: Pipeline;
  rawYamlText?: string;
  draftRevision: number;
  rawRevision: number;
  /** Names from which the saved Orchestrator entry was retitled. */
  retitledFrom?: readonly string[];
  /** Frees the editor's save guard, held until main reports the save. */
  release: () => void;
}

type RememberedSnapshot = HeldSnapshot | (SnapshotRoute & { kind: 'expired' });

function toValidationIssues(
  pipeline: Pipeline,
): PipelineEditorValidationIssue[] {
  return getDraftValidation(pipeline).map((issue) => ({
    type: issue.type,
    path: issue.path,
    message: issue.message,
  }));
}

/**
 * Renderer end of the pipeline-editor renderer-tool round-trip. Mirrors
 * {@link AppAdvisorRuntimeBridge}: it subscribes to main-process tool requests
 * over `window.api.pipelineEditor.onToolRequest`, applies each request to the
 * mounted editor (or to page/navigation state when no editor is mounted) via
 * the {@link usePipelineEditorBridgeStore}, and replies with
 * `completeToolRequest`.
 *
 * Mounted once at the `PipelinesPage` root (outside the list/editor switch) so
 * it lives across list↔editor navigation.
 */
export function PipelineEditorRuntimeBridge(): JSX.Element {
  const responseCacheRef = useRef<
    Map<string, PipelineEditorRendererToolResponse>
  >(new Map());
  const pendingEditorTargetRef = useRef<PipelineEditorControllerTarget | null>(
    null,
  );

  const snapshotsRef = useRef<Map<string, RememberedSnapshot>>(new Map());

  useEffect(() => {
    const dispose = window.api.pipelineEditor.onToolRequest((request) => {
      void handleRequest(request);
    });
    const withdrawTools = contributeInterfaceTools(
      PIPELINE_EDITOR_INTERFACE_TOOLS,
    );
    return (): void => {
      withdrawTools();
      dispose();
    };
    // `handleRequest` reads only the bridge store (via getState) and stable
    // module helpers; listing it would force a re-subscription each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <></>;

  async function handleRequest(
    request: PipelineEditorRendererToolRequest,
  ): Promise<void> {
    const { originChatId } = request;
    const cacheKey = getRendererToolRequestScopeKey(
      request.requestId,
      originChatId,
    );
    const cached = responseCacheRef.current.get(cacheKey);
    if (cached) {
      await window.api.pipelineEditor.completeToolRequest(cached);
      return;
    }

    let response: PipelineEditorRendererToolResponse;
    try {
      response = await routeRequest(request);
    } catch (error: unknown) {
      response = {
        requestId: request.requestId,
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : 'Pipeline editor renderer tool failed.',
      };
    }

    const scopedResponse = originChatId
      ? { ...response, originChatId }
      : response;
    cacheResponse(cacheKey, scopedResponse);
    await window.api.pipelineEditor.completeToolRequest(scopedResponse);
  }

  async function routeRequest(
    request: PipelineEditorRendererToolRequest,
  ): Promise<PipelineEditorRendererToolResponse> {
    const { requestId } = request;

    switch (request.kind) {
      case 'list': {
        // Refused before the page is shown, and again after waiting for it.
        if (isOtherOwner(request.originOwner)) {
          return { requestId, ok: false, error: OTHER_OWNER_MESSAGE };
        }
        const page = await getReadyPageController(requestId);
        if (!page.ok) {
          return page.response;
        }
        if (isOtherOwner(request.originOwner)) {
          return { requestId, ok: false, error: OTHER_OWNER_MESSAGE };
        }
        return {
          requestId,
          ok: true,
          pipelines: page.pageController.getPipelineRows(),
        };
      }

      case 'open': {
        // Refused before the page is shown, so nothing navigates.
        const refused = refusedNavigation(requestId, request, true);
        if (refused) {
          return refused;
        }
        const page = await getReadyPageController(requestId);
        if (!page.ok) {
          return page.response;
        }
        const opened = await page.pageController.openEditor(request.locator);
        if (!opened) {
          return { requestId, ok: false, error: KEPT_EDITING_MESSAGE };
        }
        pendingEditorTargetRef.current = opened;
        return { requestId, ok: true };
      }

      case 'create': {
        // Refused before the page is shown, so nothing navigates.
        const refused = refusedNavigation(requestId, request, true);
        if (refused) {
          return refused;
        }
        const page = await getReadyPageController(requestId);
        if (!page.ok) {
          return page.response;
        }
        const draft = await page.pageController.openNewDraft();
        if (!draft) {
          return { requestId, ok: false, error: KEPT_EDITING_MESSAGE };
        }
        pendingEditorTargetRef.current = draft;
        return { requestId, ok: true };
      }

      case 'to_list': {
        // Refused before the page is shown, so nothing navigates.
        const refused = refusedNavigation(requestId, request, false);
        if (refused) {
          return refused;
        }
        const page = await getReadyPageController(requestId);
        if (!page.ok) {
          return page.response;
        }
        const left = await page.pageController.goToList();
        if (!left) {
          return { requestId, ok: false, error: KEPT_EDITING_MESSAGE };
        }
        pendingEditorTargetRef.current = null;
        return { requestId, ok: true };
      }

      case 'get_current':
        return handleGetCurrent(requestId, request);

      case 'set_yaml':
        return handleApplyYaml(requestId, request.yaml, request);

      case 'prepare_save':
        return handlePrepareSave(requestId, request);

      case 'adopt_saved':
        return handleAdoptSaved(request);

      default: {
        // Exhaustiveness guard for the current union shape.
        const _exhaustive: never = request;
        void _exhaustive;
        return {
          requestId,
          ok: false,
          error: 'Unsupported pipeline-editor renderer-tool request.',
        };
      }
    }
  }

  /**
   * Refuses a navigation for another owner than the one this window shows,
   * and a workflow chat's navigation away from its own workflow: it may
   * neither open nor create another, nor leave an editor bound elsewhere.
   */
  function refusedNavigation(
    requestId: string,
    origin: RequestOrigin,
    opensWorkflow: boolean,
  ): PipelineEditorRendererToolResponse | null {
    if (isOtherOwner(origin.originOwner)) {
      return { requestId, ok: false, error: OTHER_OWNER_MESSAGE };
    }
    if (origin.originScopeId === undefined) {
      return null;
    }
    const editorController =
      usePipelineEditorBridgeStore.getState().editorController;
    if (
      opensWorkflow ||
      (editorController !== null &&
        editorController.getWorkflowScopeId?.() !== origin.originScopeId)
    ) {
      return { requestId, ok: false, error: OTHER_WORKFLOW_EDITOR_MESSAGE };
    }
    return null;
  }

  function handleGetCurrent(
    requestId: string,
    origin: RequestOrigin,
  ): Promise<PipelineEditorRendererToolResponse> {
    return withReadyEditorController(
      requestId,
      origin,
      (readyEditorController) => {
        const editor = readyEditorController.getEditor();
        if (readyEditorController.isRawMode()) {
          const rawError = readyEditorController.getRawYamlError();
          const rawYamlText = readyEditorController.getRawYamlText();
          const rawValidation:
            | { success: true; pipeline: Pipeline }
            | { success: false; error: string } =
            rawError !== null
              ? { success: false, error: rawError }
              : tryParseAndValidateYaml(rawYamlText);
          return {
            requestId,
            ok: true,
            pipelineYaml: rawYamlText,
            isDirty: readyEditorController.isRawYamlDirty() || editor.isDirty,
            validation: rawValidation.success
              ? toValidationIssues(rawValidation.pipeline)
              : [{ type: 'error', path: '', message: rawValidation.error }],
            readonly: editor.readonly,
          };
        }

        return {
          requestId,
          ok: true,
          pipelineYaml: serializePipelineToYaml(editor.pipeline as Pipeline),
          isDirty: editor.isDirty,
          validation: editor.validation.map((issue) => ({
            type: issue.type,
            path: issue.path,
            message: issue.message,
          })),
          readonly: editor.readonly,
        };
      },
    );
  }

  /**
   * Runs `handleReady` on the ready editor. A workflow assistant turn's
   * request (phase 01f3) acts only on an editor bound to the turn's own
   * workflow scope, so it never reads or overwrites another workflow.
   */
  async function withReadyEditorController(
    requestId: string,
    origin: RequestOrigin,
    handleReady: (
      editorController: PipelineEditorControllerAdapter,
    ) =>
      | PipelineEditorRendererToolResponse
      | Promise<PipelineEditorRendererToolResponse>,
    options?: { registerDraft: true },
  ): Promise<PipelineEditorRendererToolResponse> {
    const ready = await waitForReadyEditorController(requestId);
    if (!ready.ok) {
      return ready.response;
    }
    // Checked as it acts, against the owner this window shows: a draft
    // read, written or snapshotted is never another owner's.
    if (isOtherOwner(origin.originOwner)) {
      return { requestId, ok: false, error: OTHER_OWNER_MESSAGE };
    }
    const controller = ready.editorController;
    const target = controller.getTarget();
    const draftKey = options?.registerDraft ? target.draftKey : undefined;
    const canRegisterDraft =
      draftKey !== undefined &&
      window.api?.pipelineEditor?.resolveWorkflowChatScope !== undefined;
    const originScopeId = origin.originScopeId;
    const boundScopeId = controller.getWorkflowScopeId?.();
    if (
      originScopeId !== undefined &&
      boundScopeId !== originScopeId &&
      (!canRegisterDraft || boundScopeId !== undefined)
    ) {
      return { requestId, ok: false, error: OTHER_WORKFLOW_EDITOR_MESSAGE };
    }
    if (canRegisterDraft) {
      const selection = captureWorkflowOwnerSelection();
      const scopeId = await resolvePipelineAssistantScope(
        { kind: 'draft', draftKey },
        selection.ownerKey,
      );
      const sameEditor = (): boolean =>
        usePipelineEditorBridgeStore.getState().editorController ===
          controller && targetsMatch(controller.getTarget(), target);
      if (
        selection.isCurrent() &&
        sameEditor() &&
        controller.getWorkflowScopeId?.() === undefined &&
        (originScopeId === undefined || originScopeId === scopeId)
      ) {
        usePipelineAssistantScopeStore.getState().requestRetry();
        if (originScopeId !== undefined) {
          await waitForBridgeCondition(() => {
            const currentScope = controller.getWorkflowScopeId?.();
            return !selection.isCurrent() ||
              !sameEditor() ||
              currentScope !== undefined
              ? true
              : null;
          }, EDITOR_CONTROLLER_TIMEOUT_MS);
        }
      }
      if (!selection.isCurrent()) {
        return { requestId, ok: false, error: OTHER_OWNER_MESSAGE };
      }
      const current = getReadyEditorController(
        requestId,
        usePipelineEditorBridgeStore.getState().editorController,
      );
      if (!current.ok) return current.response;
      if (
        current.editorController !== controller ||
        !targetsMatch(controller.getTarget(), target) ||
        (originScopeId !== undefined &&
          (originScopeId !== scopeId ||
            controller.getWorkflowScopeId?.() !== originScopeId))
      ) {
        return { requestId, ok: false, error: OTHER_WORKFLOW_EDITOR_MESSAGE };
      }
    }
    return handleReady(ready.editorController);
  }

  /**
   * Keeps the draft main will save and describes it: which pipeline it
   * saves over and the revision this editor loaded, the save's precondition.
   */
  function forgetSnapshot(id: string): RememberedSnapshot | undefined {
    const remembered = snapshotsRef.current.get(id);
    snapshotsRef.current.delete(id);
    if (remembered?.kind === 'held') remembered.release();
    return remembered;
  }

  /**
   * Keeps the draft and its acquired save hold until main settles the save.
   */
  function rememberSnapshot(
    editorController: PipelineEditorControllerAdapter,
    pipeline: Pipeline,
    releaseHold: () => void,
    rawYamlText?: string,
    retitledFrom?: HeldSnapshot['retitledFrom'],
  ): PipelineEditorSaveSnapshot {
    const editor = editorController.getEditor();
    const id = crypto.randomUUID();
    const target = editorController.getTarget();
    const info = editor.pipelineInfo;
    const owner = captureWorkflowOwnerSelection();
    const route: SnapshotRoute = {
      target,
      ownerKey: owner.ownerKey,
      accountEpoch: useWorkspaceContextStore.getState().accountEpoch,
      scopeId: editorController.getWorkflowScopeId?.(),
    };
    const timer = setTimeout(() => {
      // A late result can still record the promotion or conflict. It no
      // longer owns the editor and cannot apply the captured document.
      snapshotsRef.current.set(id, { ...route, kind: 'expired' });
      releaseHold();
    }, SAVE_HOLD_TIMEOUT_MS);
    snapshotsRef.current.set(id, {
      ...route,
      kind: 'held',
      controller: editorController,
      owner,
      ...(info ? { loaded: { id: info.id, source: info.source } } : {}),
      pipeline,
      draftRevision: editor.getDraftRevision(),
      rawRevision: editorController.getRawYamlEditRevision(),
      ...(rawYamlText === undefined ? {} : { rawYamlText }),
      ...(retitledFrom === undefined ? {} : { retitledFrom }),
      release: (): void => {
        clearTimeout(timer);
        releaseHold();
      },
    });
    while (snapshotsRef.current.size > MAX_REMEMBERED_SNAPSHOTS) {
      const oldest = snapshotsRef.current.keys().next().value;
      if (oldest === undefined) break;
      forgetSnapshot(oldest);
    }
    return {
      id,
      target: {
        ...(info?.id ? { persistedId: info.id } : {}),
        ...(info?.source ? { source: info.source } : {}),
        ...(info?.revision === undefined ? {} : { revision: info.revision }),
        ...(target.draftKey ? { draftKey: target.draftKey } : {}),
        ...(target.sharedRemoteId
          ? { sharedRemoteId: target.sharedRemoteId }
          : {}),
      },
      pipeline,
    };
  }

  /**
   * The window's half of an agent save: the draft for main to save, or, when
   * another save is running, today's refusal.
   */
  function toSave(
    state: Pick<
      PipelineEditorRendererToolResponse,
      'requestId' | 'pipelineYaml' | 'isDirty' | 'validation'
    >,
    editorController: PipelineEditorControllerAdapter,
    draft: Pipeline,
    draftYamlText?: string,
  ): PipelineEditorRendererToolResponse {
    // A renamed Orchestrator workflow's new entries take its new name
    // (CAN-5782). Main saves the retitled draft and the agent's result shows
    // it; the editor shows it once the save is adopted.
    const editor = editorController.getEditor();
    const info = editor.pipelineInfo;
    const pipeline =
      info?.source === 'user'
        ? retitleChatAutomationEntry(draft, editor.retitleFromNames())
        : draft;
    const retitled = pipeline !== draft && info !== null;
    // The raw text the editor shows, clean or not, so adoption can retitle
    // it too.
    const shownYamlText =
      draftYamlText ??
      (editorController.isRawMode()
        ? editorController.getRawYamlText()
        : undefined);
    const releaseHold = editor.holdSave();
    if (!releaseHold)
      return {
        ...state,
        ok: false,
        error: editor.lastSaveError() ?? editor.error ?? SAVE_BUSY_MESSAGE,
        readonly: false,
      };
    let snapshot: PipelineEditorSaveSnapshot | undefined;
    try {
      snapshot = rememberSnapshot(
        editorController,
        pipeline,
        releaseHold,
        shownYamlText,
        retitled ? editor.retitleFromNames() : undefined,
      );
      const response = {
        ...state,
        ...(retitled
          ? {
              pipelineYaml: serializePipelineToYaml(pipeline),
              validation: toValidationIssues(pipeline),
            }
          : {}),
        ok: true,
        readonly: false,
        snapshot,
      };
      return response;
    } catch (error) {
      if (snapshot === undefined) releaseHold();
      else forgetSnapshot(snapshot.id);
      throw error;
    }
  }

  /** Validates the agent's YAML and stages it for main to save (CAN-5822). */
  async function handleApplyYaml(
    requestId: string,
    yamlText: string,
    origin: RequestOrigin,
  ): Promise<PipelineEditorRendererToolResponse> {
    return withReadyEditorController(
      requestId,
      origin,
      (readyEditorController) => {
        const editor = readyEditorController.getEditor();
        if (editor.readonly) {
          return {
            requestId,
            ok: false,
            error: READONLY_MESSAGE,
            readonly: true,
          };
        }
        if (editor.hasReconciliationRequired()) {
          return {
            requestId,
            ok: false,
            error: WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE,
            isDirty: editor.isDirty,
            readonly: false,
          };
        }

        const result = tryParseAndValidateYaml(yamlText);
        if (!result.success) {
          // Parse/validation failure: report it without mutating the editor.
          return {
            requestId,
            ok: false,
            error: result.error,
            readonly: false,
          };
        }

        return toSave(
          {
            requestId,
            pipelineYaml: serializePipelineToYaml(result.pipeline),
            isDirty: true,
            validation: toValidationIssues(result.pipeline),
          },
          readyEditorController,
          result.pipeline,
          readyEditorController.isRawMode() ? yamlText : undefined,
        );
      },
      { registerDraft: true },
    );
  }

  /** Hands main a snapshot of the draft, including any valid raw buffer. */
  async function handlePrepareSave(
    requestId: string,
    origin: RequestOrigin,
  ): Promise<PipelineEditorRendererToolResponse> {
    return withReadyEditorController(
      requestId,
      origin,
      (readyEditorController) => {
        const editor = readyEditorController.getEditor();
        if (editor.readonly) {
          return {
            requestId,
            ok: false,
            error: READONLY_MESSAGE,
            readonly: true,
          };
        }
        if (editor.hasReconciliationRequired()) {
          return {
            requestId,
            ok: false,
            error: WORKFLOW_RECONCILIATION_REQUIRED_MESSAGE,
            isDirty: editor.isDirty,
            readonly: false,
          };
        }
        if (editor.saving) {
          return {
            requestId,
            ok: false,
            error: editor.error ?? SAVE_BUSY_MESSAGE,
            isDirty: editor.isDirty,
            readonly: false,
          };
        }

        // Raw mode validates the proposed buffer without applying it before
        // main accepts the save.
        if (
          readyEditorController.isRawMode() &&
          readyEditorController.isRawYamlDirty()
        ) {
          const rawText = readyEditorController.getRawYamlText();
          const result = tryParseAndValidateYaml(rawText);
          if (!result.success) {
            readyEditorController.applyRawYaml();
            return { requestId, ok: false, error: result.error };
          }
          return toSave(
            {
              requestId,
              pipelineYaml: serializePipelineToYaml(result.pipeline),
              isDirty: true,
              validation: toValidationIssues(result.pipeline),
            },
            readyEditorController,
            result.pipeline,
            rawText,
          );
        }

        const { pipeline } = editor;
        if (!pipeline) {
          return { requestId, ok: false, error: NO_PIPELINE_LOADED_MESSAGE };
        }
        return toSave(
          {
            requestId,
            pipelineYaml: serializePipelineToYaml(pipeline),
            validation: toValidationIssues(pipeline),
            isDirty: editor.isDirty,
          },
          readyEditorController,
          pipeline,
        );
      },
      { registerDraft: true },
    );
  }

  /**
   * Shows what core saved as the editor's saved state, when the editor still
   * shows the pipeline it was saved from. Edits made since stay unsaved.
   */
  function handleAdoptSaved(
    request: Extract<
      PipelineEditorRendererToolRequest,
      { kind: 'adopt_saved' }
    >,
  ): PipelineEditorRendererToolResponse {
    const { requestId, saved } = request;
    // Main reports every save it ran, so the save guard is freed either way.
    const remembered = forgetSnapshot(request.snapshotId);
    if (
      !remembered ||
      remembered.accountEpoch !==
        useWorkspaceContextStore.getState().accountEpoch ||
      (request.originOwner !== undefined &&
        request.originOwner !== remembered.ownerKey) ||
      (request.originScopeId !== undefined &&
        request.originScopeId !== remembered.scopeId)
    ) {
      return { requestId, ok: true };
    }
    const editorController =
      usePipelineEditorBridgeStore.getState().editorController;
    const shown = editorController?.getEditor().pipelineInfo;
    if (
      remembered.kind === 'expired' ||
      !remembered.owner.isCurrent() ||
      editorController !== remembered.controller ||
      (request.originScopeId !== undefined &&
        editorController.getWorkflowScopeId?.() !== request.originScopeId) ||
      !targetsMatch(editorController.getTarget(), remembered.target) ||
      shown?.id !== remembered.loaded?.id ||
      shown?.source !== remembered.loaded?.source
    ) {
      // A different editor cannot adopt the save, but a later visit can
      // recover the conflict or load the promoted definition.
      const { draftKey, pipelineId, sharedRemoteId } = remembered.target;
      const pending = request.reconciliationRequired;
      const { ownerKey } = remembered;
      if (pending?.draftKey !== undefined) {
        rememberWorkflowDraftReconciliation(
          pending.draftKey,
          ownerKey,
          pending,
        );
      } else if (
        draftKey !== undefined &&
        pipelineId === null &&
        sharedRemoteId === undefined
      ) {
        if (pending !== undefined) {
          rememberWorkflowDraftReconciliation(draftKey, ownerKey, pending);
        } else if (saved?.kind === 'stored' && saved.info.source === 'user') {
          recordPromotedWorkflowDraft(
            draftKey,
            { kind: 'pipeline', pipelineId: saved.info.id, source: 'user' },
            ownerKey,
          );
        }
      }
      return { requestId, ok: true };
    }
    if (request.reconciliationRequired !== undefined) {
      editorController
        .getEditor()
        .latchReconciliation(request.reconciliationRequired);
      return { requestId, ok: true };
    }
    if (!saved) {
      return { requestId, ok: true };
    }
    const info =
      saved.kind === 'stored'
        ? saved.info
        : sharedDetailToPipelineInfo(saved.detail);
    const { retitledFrom } = remembered;
    const editor = editorController.getEditor();
    const unchanged =
      editor.getDraftRevision() === remembered.draftRevision &&
      editorController.getRawYamlEditRevision() === remembered.rawRevision &&
      !hasPendingWorkflowFieldEdits();
    let shownDraft = unchanged ? remembered.pipeline : undefined;
    let deferRetitle = false;
    const rawAdopted = unchanged && editorController.isRawMode();
    if (rawAdopted) {
      const text =
        retitledFrom === undefined && remembered.rawYamlText !== undefined
          ? remembered.rawYamlText
          : serializePipelineToYaml(remembered.pipeline);
      editorController.setRawYamlText(text);
      editorController.resetRawYamlBaseline(text);
      editorController.clearRawYamlError();
    } else if (!unchanged && retitledFrom !== undefined) {
      if (editor.pipeline !== null) {
        shownDraft = retitleChatAutomationEntry(
          editor.pipeline,
          retitledFrom,
          info.name,
        );
      }
      if (editorController.isRawMode()) {
        const typed = retitleRawYaml(
          editorController.getRawYamlText(),
          retitledFrom,
          info.name,
        );
        if (typed === null) deferRetitle = true;
        else editorController.setRawYamlText(typed);
      }
    }
    editorController.adoptSaved(
      remembered.pipeline,
      info,
      shownDraft,
      rawAdopted,
    );
    if (deferRetitle && retitledFrom !== undefined)
      editor.deferRetitleFrom(retitledFrom);
    return { requestId, ok: true };
  }

  function cacheResponse(
    cacheKey: string,
    response: PipelineEditorRendererToolResponse,
  ): void {
    responseCacheRef.current.set(cacheKey, response);
    if (responseCacheRef.current.size > 100) {
      const firstKey = responseCacheRef.current.keys().next().value;
      if (firstKey !== undefined) {
        responseCacheRef.current.delete(firstKey);
      }
    }
  }

  function getReadyEditorController(
    requestId: string,
    editorController: PipelineEditorControllerAdapter | null,
  ):
    | { ok: true; editorController: PipelineEditorControllerAdapter }
    | { ok: false; response: PipelineEditorRendererToolResponse } {
    if (!editorController) {
      return {
        ok: false,
        response: {
          requestId,
          ok: false,
          error: pendingEditorTargetRef.current
            ? NO_PIPELINE_LOADED_MESSAGE
            : NO_EDITOR_MESSAGE,
        },
      };
    }

    const pendingTarget = pendingEditorTargetRef.current;
    if (pendingTarget) {
      if (!targetsMatch(editorController.getTarget(), pendingTarget)) {
        return {
          ok: false,
          response: {
            requestId,
            ok: false,
            error: NO_PIPELINE_LOADED_MESSAGE,
          },
        };
      }

      const editor = editorController.getEditor();
      if (editor.loading) {
        return {
          ok: false,
          response: {
            requestId,
            ok: false,
            error: NO_PIPELINE_LOADED_MESSAGE,
          },
        };
      }
      if (!editor.pipeline) {
        pendingEditorTargetRef.current = null;
        return {
          ok: false,
          response: {
            requestId,
            ok: false,
            error: editor.error ?? 'Failed to load the requested pipeline.',
          },
        };
      }
      pendingEditorTargetRef.current = null;
    }

    const editor = editorController.getEditor();
    if (editor.loading || !editor.pipeline) {
      return {
        ok: false,
        response: { requestId, ok: false, error: NO_PIPELINE_LOADED_MESSAGE },
      };
    }

    return { ok: true, editorController };
  }

  async function getReadyPageController(
    requestId: string,
  ): Promise<
    | { ok: true; pageController: PipelineEditorPageController }
    | { ok: false; response: PipelineEditorRendererToolResponse }
  > {
    const current = usePipelineEditorBridgeStore.getState().pageController;
    if (current) {
      return { ok: true, pageController: current };
    }

    useNavigationStore.getState().navigate('workflows-library');

    const pageController = await waitForBridgeState(
      (state) => state.pageController,
      PAGE_CONTROLLER_TIMEOUT_MS,
    );
    if (!pageController) {
      return {
        ok: false,
        response: {
          requestId,
          ok: false,
          error: `${NO_PAGE_MESSAGE} Timed out waiting for it to mount.`,
        },
      };
    }
    return { ok: true, pageController };
  }

  async function waitForReadyEditorController(
    requestId: string,
  ): Promise<
    | { ok: true; editorController: PipelineEditorControllerAdapter }
    | { ok: false; response: PipelineEditorRendererToolResponse }
  > {
    const initial = getReadyEditorController(
      requestId,
      usePipelineEditorBridgeStore.getState().editorController,
    );
    if (initial.ok || initial.response.error !== NO_PIPELINE_LOADED_MESSAGE) {
      return initial;
    }
    if (!pendingEditorTargetRef.current) {
      return initial;
    }

    useNavigationStore.getState().navigate('workflows-library');

    const ready = await waitForBridgeCondition(() => {
      const next = getReadyEditorController(
        requestId,
        usePipelineEditorBridgeStore.getState().editorController,
      );
      return next.ok || next.response.error !== NO_PIPELINE_LOADED_MESSAGE
        ? next
        : null;
    }, EDITOR_CONTROLLER_TIMEOUT_MS);

    return (
      ready ?? {
        ok: false,
        response: {
          requestId,
          ok: false,
          error: NO_PIPELINE_LOADED_MESSAGE,
        },
      }
    );
  }
}

/** Who a request acts for: a workflow chat's scope and the turn's owner. */
type RequestOrigin = Pick<
  PipelineEditorRendererToolRequest,
  'originScopeId' | 'originOwner'
>;

/** Whether a turn's owner is not the owner this window shows. */
function isOtherOwner(originOwner: string | undefined): boolean {
  return (
    originOwner !== undefined &&
    serializeWorkspaceContext(
      useWorkspaceContextStore.getState().state.context,
    ) !== originOwner
  );
}

function targetsMatch(
  current: PipelineEditorControllerTarget,
  expected: PipelineEditorControllerTarget,
): boolean {
  return (
    current.pipelineId === expected.pipelineId &&
    current.draftKey === expected.draftKey &&
    current.cwd === expected.cwd &&
    current.pipelineFilePath === expected.pipelineFilePath &&
    current.sharedRemoteId === expected.sharedRemoteId
  );
}

function waitForBridgeState<T>(
  select: (state: PipelineEditorBridgeState) => T | null,
  timeoutMs: number,
): Promise<T | null> {
  return waitForBridgeCondition(
    () => select(usePipelineEditorBridgeStore.getState()),
    timeoutMs,
  );
}

function waitForBridgeCondition<T>(
  select: () => T | null,
  timeoutMs: number,
): Promise<T | null> {
  const current = select();
  if (current) {
    return Promise.resolve(current);
  }

  return new Promise((resolve) => {
    let done = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    const finish = (value: T | null): void => {
      if (done) return;
      done = true;
      if (interval !== null) {
        clearInterval(interval);
      }
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    };
    const check = (): void => {
      const next = select();
      if (next) {
        finish(next);
      }
    };
    const unsubscribe = usePipelineEditorBridgeStore.subscribe(check);
    const timer = setTimeout(() => finish(null), timeoutMs);
    interval = setInterval(check, BRIDGE_WAIT_INTERVAL_MS);
    check();
  });
}
