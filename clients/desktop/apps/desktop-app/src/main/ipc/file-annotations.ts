import { normalize } from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  annotationDataRootPaths,
  normalizeFileAnnotationDocument,
} from '@canopy/core-runtime/node/annotations';
import {
  IPC_CHANNELS,
  type FileAnnotationDocument,
  type FileAnnotationsAppendRequest,
  type FileAnnotationsDismissRequest,
  type FileAnnotationsGetRequest,
  type FileAnnotationsSaveAnswer,
  type FileAnnotationsSaveRequest,
} from '@canopy/desktop-shared/types';
import { ANNOTATION_ERROR_CODES } from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  annotationCaller,
  createHostAnnotationProjection,
  portableAnnotations,
  portableCommentThreads,
  toHostFileAnnotationDocument,
} from '../canopy-runtime/annotation-legacy-projection';
import { withFileAnnotationsUpdateWindows } from '../canopy-runtime/annotation-update-publisher';
import { getDataDir } from '../lib/paths';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

type AnnotationDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;
type CanopyCaller = ReturnType<DesktopIpcCallerResolver>;

function validateScope(request: { projectId: string; worktreeId: string }): {
  projectId: string;
  worktreeId: string;
} {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  return { projectId: request.projectId, worktreeId: request.worktreeId };
}

function expectedRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    return value;
  throw new Error('Invalid expectedRevision');
}

function isOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === ANNOTATION_ERROR_CODES.OUTCOME_UNKNOWN
  );
}

function threadIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export async function getFileAnnotationsForIpc(
  dispatcher: AnnotationDispatcher,
  caller: CanopyCaller,
  request: FileAnnotationsGetRequest,
): Promise<FileAnnotationDocument> {
  const scope = validateScope(request);
  const projection = await createHostAnnotationProjection(scope);
  const filePath = await annotationDataRootPaths(
    getDataDir(),
    hostPlatformOperatingSystem(),
  ).project(normalize(request.filePath));
  const { document } = await dispatcher.query(
    'core.annotation.document.get',
    { scope, file: projection.fileRef(filePath) },
    { caller: annotationCaller(caller, 'read') },
  );
  return toHostFileAnnotationDocument(document, projection);
}

export async function saveFileAnnotationsForIpc(
  dispatcher: AnnotationDispatcher,
  caller: CanopyCaller,
  request: FileAnnotationsSaveRequest,
): Promise<FileAnnotationsSaveAnswer> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  const revision = expectedRevision(request.expectedRevision);
  const parsed = normalizeFileAnnotationDocument(request.document);
  if (!parsed) {
    throw new Error('Invalid file annotation document.');
  }
  const projection = await createHostAnnotationProjection(scope);
  const incoming = await annotationDataRootPaths(
    getDataDir(),
    hostPlatformOperatingSystem(),
  ).document(parsed);
  const saving = dispatcher.instruction(
    'core.annotation.document.save',
    {
      scope,
      document: {
        file: projection.fileRef(incoming.filePath),
        annotations: portableAnnotations(incoming.annotations, projection),
        commentThreads: portableCommentThreads(
          incoming.commentThreads,
          projection,
        ),
      },
      baseCommentThreadIds: threadIds(request.baseCommentThreadIds),
      ...(revision !== undefined ? { expectedRevision: revision } : {}),
    },
    { caller: annotationCaller(caller, 'write') },
  );
  try {
    const { document } = await saving;
    return toHostFileAnnotationDocument(document, projection);
  } catch (error) {
    if (!isOutcomeUnknown(error)) throw error;
    const stored = await dispatcher
      .query(
        'core.annotation.document.get',
        { scope, file: projection.fileRef(incoming.filePath) },
        { caller: annotationCaller(caller, 'read') },
      )
      .catch(() => undefined);
    return {
      ...(stored
        ? toHostFileAnnotationDocument(stored.document, projection)
        : { ...request.document, revision: revision ?? 0 }),
      outcome: 'unknown',
    };
  }
}

export async function appendFileAnnotationsForIpc(
  dispatcher: AnnotationDispatcher,
  caller: CanopyCaller,
  request: FileAnnotationsAppendRequest,
): Promise<FileAnnotationDocument> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  const parsed = normalizeFileAnnotationDocument(request);
  if (!parsed) {
    throw new Error('Invalid file annotation append request.');
  }
  const projection = await createHostAnnotationProjection(scope);
  const incoming = await annotationDataRootPaths(
    getDataDir(),
    hostPlatformOperatingSystem(),
  ).document(parsed);
  const file = projection.fileRef(incoming.filePath);
  const appending = dispatcher.instruction(
    'core.annotation.document.append',
    {
      scope,
      file,
      annotations: portableAnnotations(incoming.annotations, projection),
      commentThreads: portableCommentThreads(
        incoming.commentThreads,
        projection,
      ),
    },
    { caller: annotationCaller(caller, 'write') },
  );
  try {
    const { document } = await appending;
    return toHostFileAnnotationDocument(document, projection);
  } catch (error) {
    if (!isOutcomeUnknown(error)) throw error;
    const stored = await dispatcher
      .query(
        'core.annotation.document.get',
        { scope, file },
        { caller: annotationCaller(caller, 'read') },
      )
      .catch(() => {
        throw error;
      });
    return toHostFileAnnotationDocument(stored.document, projection);
  }
}

export async function dismissFileAnnotationForIpc(
  dispatcher: AnnotationDispatcher,
  caller: CanopyCaller,
  request: FileAnnotationsDismissRequest,
): Promise<FileAnnotationDocument> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.annotationId, 'annotationId');
  const projection = await createHostAnnotationProjection(scope);
  const filePath = await annotationDataRootPaths(
    getDataDir(),
    hostPlatformOperatingSystem(),
  ).project(normalize(request.filePath));
  const { document } = await dispatcher.instruction(
    'core.annotation.document.dismiss',
    {
      scope,
      file: projection.fileRef(filePath),
      annotationId: request.annotationId,
    },
    { caller: annotationCaller(caller, 'write') },
  );
  return toHostFileAnnotationDocument(document, projection);
}

export function registerFileAnnotationsHandlers(
  getWindows: () => Array<BrowserWindow | null>,
  dispatcher: AnnotationDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[FileAnnotationsGetRequest], FileAnnotationDocument>(
    IPC_CHANNELS.fileAnnotationsGet,
    (event: IpcMainInvokeEvent, request) =>
      getFileAnnotationsForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[FileAnnotationsSaveRequest], FileAnnotationsSaveAnswer>(
    IPC_CHANNELS.fileAnnotationsSave,
    (event: IpcMainInvokeEvent, request) =>
      withFileAnnotationsUpdateWindows(getWindows, () =>
        saveFileAnnotationsForIpc(dispatcher, resolveCaller(event), request),
      ),
  );

  registerIpcHandler<[FileAnnotationsAppendRequest], FileAnnotationDocument>(
    IPC_CHANNELS.fileAnnotationsAppend,
    (event: IpcMainInvokeEvent, request) =>
      withFileAnnotationsUpdateWindows(getWindows, () =>
        appendFileAnnotationsForIpc(dispatcher, resolveCaller(event), request),
      ),
  );

  registerIpcHandler<[FileAnnotationsDismissRequest], FileAnnotationDocument>(
    IPC_CHANNELS.fileAnnotationsDismiss,
    (event: IpcMainInvokeEvent, request) =>
      withFileAnnotationsUpdateWindows(getWindows, () =>
        dismissFileAnnotationForIpc(dispatcher, resolveCaller(event), request),
      ),
  );
}
