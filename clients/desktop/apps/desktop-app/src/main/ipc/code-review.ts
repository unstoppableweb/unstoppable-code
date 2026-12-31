import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  REVIEW_GRANTS,
  ReviewCommentThreadSchema,
  type CanopyCallerDescriptor,
  type CodeReviewRecord,
  type ReviewCommentThread as ReviewThreadRecord,
  type ReviewScope,
  type ReviewStateFailure,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  normalizeCodeReviewFile,
  type CodeReviewArmRequest,
  type CodeReviewFile,
  type CodeReviewGenerateRequest,
  type CodeReviewGenerationResult,
  type CodeReviewGetRequest,
  type CodeReviewGetResponse,
  type CodeReviewModalOpenRequest,
  type CodeReviewSaveCommentsRequest,
  type CodeReviewStateMutationFailure,
} from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';
import { validateId } from '../lib/validation';
import {
  requestManualCodeReviewRefresh,
  setCodeReviewModalOpen,
} from '../canopy-runtime/core-review-scheduler';
import { CodeReviewStateAdmissionError } from '../lib/code-review-persistence';
import {
  createReviewInDaemon,
  getReviewInDaemon,
  serveCodeReviewOwnerRequests,
  setReviewViewOpenInDaemon,
  type DaemonReviewGetResult,
  type DaemonReviewRouteSender,
} from '../lib/daemon-review-route';
import { logMainProcessWarn } from '../lib/main-process-logging';

type ReviewDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

function reviewCaller(
  caller: CanopyCallerDescriptor,
  access: 'read' | 'write',
): CanopyCallerDescriptor {
  return { ...caller, grants: [REVIEW_GRANTS[access]] };
}

function validateScope(request: CodeReviewGetRequest): ReviewScope {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  return { projectId: request.projectId, worktreeId: request.worktreeId };
}

function legacyError(error: unknown): unknown {
  if (
    error instanceof CanopyOperationError &&
    (error.runtimeCause instanceof CodeReviewStateAdmissionError ||
      (error.runtimeCause instanceof Error &&
        error.payload.kind === 'internal'))
  )
    return error.runtimeCause;
  return error;
}

function mutationFailure(
  scope: ReviewScope,
  reason: ReviewStateFailure,
): CodeReviewStateMutationFailure {
  const refusal = new CodeReviewStateAdmissionError(
    scope.projectId,
    scope.worktreeId,
    '',
    reason,
  );
  return {
    code: refusal.code,
    reason: refusal.reason,
    message: refusal.message,
  };
}

function desktopReview(review: CodeReviewRecord): CodeReviewFile {
  const file = normalizeCodeReviewFile(review);
  const skippedAnnotations = review.annotations?.skippedAnnotations;
  return file.annotations && skippedAnnotations !== undefined
    ? { ...file, annotations: { ...file.annotations, skippedAnnotations } }
    : file;
}

async function projected<Result>(call: () => Promise<Result>): Promise<Result> {
  try {
    return await call();
  } catch (error) {
    throw legacyError(error);
  }
}

function savableThreads(threads: readonly unknown[]): ReviewThreadRecord[] {
  return threads.map((thread) => {
    const parsed = ReviewCommentThreadSchema.safeParse(thread);
    if (!parsed.success)
      throw new Error('This comment thread could not be saved.');
    return parsed.data;
  });
}

export async function getCodeReviewForIpc(
  dispatcher: ReviewDispatcher,
  caller: CanopyCallerDescriptor,
  request: CodeReviewGetRequest,
  sender: DaemonReviewRouteSender,
): Promise<CodeReviewGetResponse> {
  const scope = validateScope(request);
  const readCaller = reviewCaller(caller, 'read');
  const inProcess = (): Promise<DaemonReviewGetResult> =>
    dispatcher.query('core.review.get', { scope }, { caller: readCaller });
  const result = await projected(() =>
    getReviewInDaemon(scope, readCaller, sender, inProcess),
  );
  return {
    review: desktopReview(result.review),
    fingerprint: result.fingerprint,
    ...(result.skippedCommentThreads === undefined
      ? {}
      : { skippedCommentThreads: result.skippedCommentThreads }),
    ...(result.stateFailure === undefined
      ? {}
      : { mutationFailure: mutationFailure(scope, result.stateFailure) }),
  };
}

export async function armCodeReviewForIpc(
  dispatcher: ReviewDispatcher,
  caller: CanopyCallerDescriptor,
  request: CodeReviewArmRequest,
): Promise<CodeReviewGenerationResult> {
  const scope = validateScope(request);
  return projected(() =>
    dispatcher.instruction(
      'core.review.arm',
      { scope },
      {
        caller: reviewCaller(caller, 'write'),
        metadata: { idempotencyKey: randomUUID() },
      },
    ),
  );
}

export async function saveCodeReviewCommentsForIpc(
  dispatcher: ReviewDispatcher,
  caller: CanopyCallerDescriptor,
  request: CodeReviewSaveCommentsRequest,
): Promise<CodeReviewFile | null> {
  const scope = validateScope(request);
  const commentThreads = savableThreads(request.commentThreads);
  const baseCommentThreads =
    request.baseCommentThreads === undefined
      ? undefined
      : savableThreads(request.baseCommentThreads);
  const { review } = await projected(() =>
    dispatcher.instruction(
      'core.review.comment.upsert',
      {
        scope,
        commentThreads,
        baseCommentThreadIds: request.baseCommentThreadIds,
        baseCommentThreads,
      },
      {
        caller: reviewCaller(caller, 'write'),
        metadata: { idempotencyKey: randomUUID() },
      },
    ),
  );
  return desktopReview(review);
}

const visibilityLeases = new WeakMap<object, Map<string, () => void>>();

async function generateCodeReviewForIpc(
  caller: CanopyCallerDescriptor,
  request: CodeReviewGenerateRequest,
  sender: DaemonReviewRouteSender,
  getWindow: () => BrowserWindow | null,
): Promise<CodeReviewGenerationResult> {
  const scope = validateScope(request);
  return createReviewInDaemon(scope, caller, sender, () =>
    requestManualCodeReviewRefresh(scope, getWindow),
  );
}

async function setCodeReviewModalOpenForIpc(
  caller: CanopyCallerDescriptor,
  request: CodeReviewModalOpenRequest,
  sender: DaemonReviewRouteSender & {
    once?: (event: 'destroyed', listener: () => void) => unknown;
  },
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  if (typeof request.open !== 'boolean')
    throw new Error('open must be a boolean');
  if (request.consumerId !== undefined)
    validateId(request.consumerId, 'consumerId');
  const key = `${request.projectId}/${request.worktreeId}/${request.consumerId !== undefined ? `id:${request.consumerId}` : 'legacy'}`;
  let leases = visibilityLeases.get(sender);
  if (!leases) {
    leases = new Map();
    visibilityLeases.set(sender, leases);
    const ownedLeases = leases;
    const release = (): void => {
      for (const close of Array.from(ownedLeases.values())) close();
      ownedLeases.clear();
    };
    if (typeof sender.once === 'function') sender.once('destroyed', release);
    if (typeof sender.on === 'function')
      sender.on('render-process-gone', release);
  }
  let registeredClose: (() => void) | undefined;
  let priorClose: (() => void) | undefined;
  if (request.open) {
    const closeRequest: CodeReviewModalOpenRequest = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      open: false,
      ...(request.consumerId !== undefined
        ? { consumerId: request.consumerId }
        : {}),
    };
    registeredClose = (): void => {
      void setReviewViewOpenInDaemon(closeRequest, caller, sender, () => {
        setCodeReviewModalOpen(
          closeRequest,
          false,
          getWindow,
          closeRequest.consumerId,
        );
      }).catch((error: unknown) => {
        logMainProcessWarn('[review-control] modal close lease failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      });
    };
    leases.set(key, registeredClose);
  } else {
    priorClose = leases.get(key);
  }
  try {
    await setReviewViewOpenInDaemon(request, caller, sender, () => {
      setCodeReviewModalOpen(
        request,
        request.open,
        getWindow,
        request.consumerId,
      );
    });
    if (!request.open && priorClose && leases.get(key) === priorClose)
      leases.delete(key);
  } catch (error) {
    if (registeredClose && leases.get(key) === registeredClose)
      leases.delete(key);
    throw error;
  }
}

export function registerCodeReviewHandlers(
  getWindow: () => BrowserWindow | null,
  dispatcher: ReviewDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  serveCodeReviewOwnerRequests();

  registerIpcHandler<[CodeReviewGetRequest], CodeReviewGetResponse>(
    IPC_CHANNELS.codeReviewGet,
    (event, request) =>
      getCodeReviewForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        event.sender,
      ),
  );

  registerIpcHandler<[CodeReviewArmRequest], CodeReviewGenerationResult>(
    IPC_CHANNELS.codeReviewArm,
    (event, request) =>
      armCodeReviewForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[CodeReviewGenerateRequest], CodeReviewGenerationResult>(
    IPC_CHANNELS.codeReviewGenerate,
    (event, request) =>
      generateCodeReviewForIpc(
        resolveCaller(event),
        request,
        event.sender,
        getWindow,
      ),
  );

  registerIpcHandler<[CodeReviewSaveCommentsRequest], CodeReviewFile | null>(
    IPC_CHANNELS.codeReviewSaveComments,
    (event, request) =>
      saveCodeReviewCommentsForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[CodeReviewModalOpenRequest], void>(
    IPC_CHANNELS.codeReviewModalOpen,
    (event, request) =>
      setCodeReviewModalOpenForIpc(
        resolveCaller(event),
        request,
        event.sender,
        getWindow,
      ),
  );
}
