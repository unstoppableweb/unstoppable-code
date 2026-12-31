import { createHash, randomUUID } from 'node:crypto';
import { normalize } from 'node:path';
import {
  ANNOTATION_DOCUMENT_RESOURCE,
  ANNOTATION_ERROR_CODES,
  type AnnotationScope,
  type StoredAnnotationCommentThread,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import { annotationDataRootPaths } from './data-root-paths';
import {
  emptyFileAnnotationDocument,
  normalizeFileAnnotationDocument,
  parseFileAnnotationsState,
  readFileAnnotationsState,
  serializeFileAnnotationsState,
  validAnnotationCommentThreads,
  validFileAnnotations,
  type FileAnnotationsStateV1,
  type FileAnnotationsStateVersion,
  type StoredFileAnnotationDocument,
} from './document';
import {
  keepDamagedAnnotationStateCopy,
  keepVersionOneAnnotationStateCopy,
  type AnnotationFolderFlush,
  readAnnotationStateBytes,
  readAnnotationStateText,
  withAnnotationStateLock,
  writeAnnotationStateText,
} from './state-file';

export interface FileAnnotationEngineOptions {
  statePath(this: void, scope: AnnotationScope): string;
  dataRoot(this: void): string;
  platform: PlatformOperatingSystem;
  flushDirectory?: AnnotationFolderFlush;
  admitWrite?(this: void, scope: AnnotationScope): void | Promise<void>;
  stateVersion?: FileAnnotationsStateVersion;
  now?(this: void): Date;
  randomId?(this: void): string;
}

export interface StoredFileAnnotationThreadEntry {
  filePath: string;
  revision: number;
  thread: StoredAnnotationCommentThread;
}

export interface FileAnnotationSaveInput {
  scope: AnnotationScope;
  document: unknown;
  baseCommentThreadIds: readonly string[];
  expectedRevision?: number;
}

export interface FileAnnotationAppendInput {
  scope: AnnotationScope;
  filePath: unknown;
  annotations: unknown;
  commentThreads: unknown;
  expectedRevision?: number;
}

export interface FileAnnotationDismissInput {
  scope: AnnotationScope;
  filePath: string;
  annotationId: string;
  expectedRevision?: number;
}

export interface FileAnnotationReplyInput {
  scope: AnnotationScope;
  threadId: string;
  body: string;
  resolve: boolean;
  expectedRevision?: number;
}

export interface FileAnnotationEngine {
  readDocument(
    scope: AnnotationScope,
    filePath: string,
  ): Promise<StoredFileAnnotationDocument>;
  saveDocument(
    input: FileAnnotationSaveInput,
  ): Promise<StoredFileAnnotationDocument>;
  appendAnnotations(
    input: FileAnnotationAppendInput,
  ): Promise<StoredFileAnnotationDocument>;
  dismissAnnotation(
    input: FileAnnotationDismissInput,
  ): Promise<StoredFileAnnotationDocument>;
  replyToThread(
    input: FileAnnotationReplyInput,
  ): Promise<{ document: StoredFileAnnotationDocument; resolved: boolean }>;
  readThread(
    scope: AnnotationScope,
    threadId: string,
  ): Promise<StoredFileAnnotationThreadEntry>;
  listOpenThreads(
    scope: AnnotationScope,
  ): Promise<StoredFileAnnotationThreadEntry[]>;
}

export const FILE_COMMENT_THREAD_NOT_FOUND = 'File comment thread not found.';

export function fileAnnotationNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: ANNOTATION_ERROR_CODES.NOT_FOUND,
    message: FILE_COMMENT_THREAD_NOT_FOUND,
    details: { reason: 'NOT_FOUND' },
    retry: { kind: 'never' },
  });
}

function revisionConflictError(currentRevision: number): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: ANNOTATION_ERROR_CODES.REVISION_CONFLICT,
    message: 'The file annotations changed. Refresh them and try again.',
    details: { reason: 'REVISION_CONFLICT', currentRevision },
    retry: { kind: 'after_refresh', resource: ANNOTATION_DOCUMENT_RESOURCE },
  });
}

function damagedStateError(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: ANNOTATION_ERROR_CODES.DAMAGED_STATE,
      message:
        "This worktree's file comments could not be read, so they were left unchanged.",
      details: { reason: 'DAMAGED_STATE' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unkeptCopyError(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "This worktree's file comments couldn't be backed up before the change, so they were left unchanged.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

function outcomeUnknownError(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: ANNOTATION_ERROR_CODES.OUTCOME_UNKNOWN,
      message:
        "This worktree's file comments may not have been saved. Reload them before trying again.",
      details: { reason: 'OUTCOME_UNKNOWN', effects: 'unknown' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function assertExpectedRevision(
  stored: StoredFileAnnotationDocument | undefined,
  expectedRevision: number | undefined,
): void {
  const current = stored?.revision ?? 0;
  if (expectedRevision !== undefined && expectedRevision !== current) {
    throw revisionConflictError(current);
  }
}

function findDocument(
  state: FileAnnotationsStateV1,
  filePath: string,
): StoredFileAnnotationDocument | undefined {
  const target = normalize(filePath);
  return state.files.find((entry) => entry.filePath === target);
}

function replaceDocument(
  state: FileAnnotationsStateV1,
  document: StoredFileAnnotationDocument,
): FileAnnotationsStateV1 {
  const existingIndex = state.files.findIndex(
    (entry) => entry.filePath === document.filePath,
  );
  if (existingIndex < 0) {
    return { ...state, files: [...state.files, document] };
  }
  const files = [...state.files];
  files[existingIndex] = document;
  return { ...state, files };
}

function mergeThreads(
  stored: readonly StoredAnnotationCommentThread[],
  incoming: readonly StoredAnnotationCommentThread[],
  baseCommentThreadIds: readonly string[],
): StoredAnnotationCommentThread[] {
  const storedById = new Map(stored.map((thread) => [thread.id, thread]));
  const incomingIds = new Set(incoming.map((thread) => thread.id));
  const baseIds = new Set(baseCommentThreadIds);
  const mergedIncoming = incoming.map((thread) => {
    const existing = storedById.get(thread.id);
    if (!existing) return thread;
    const incomingCommentIds = new Set(
      thread.comments.map((comment) => comment.id),
    );
    const preservedAgentComments = existing.comments.filter(
      (comment) =>
        comment.author === 'agent' && !incomingCommentIds.has(comment.id),
    );
    return {
      ...thread,
      status:
        existing.status === 'resolved' &&
        thread.status === 'open' &&
        preservedAgentComments.length > 0
          ? existing.status
          : thread.status,
      comments: [...thread.comments, ...preservedAgentComments],
    };
  });
  const concurrentThreads = stored.filter(
    (thread) => !incomingIds.has(thread.id) && !baseIds.has(thread.id),
  );
  return [...mergedIncoming, ...concurrentThreads];
}

function hasSubmittedUserComment(
  thread: StoredAnnotationCommentThread,
): boolean {
  return thread.comments.some(
    (comment) => comment.author === 'user' && comment.staged !== true,
  );
}

function canExposeToAgent(thread: StoredAnnotationCommentThread): boolean {
  return (
    thread.anchor.annotationId === undefined || hasSubmittedUserComment(thread)
  );
}

export function createFileAnnotationEngine(
  options: FileAnnotationEngineOptions,
): FileAnnotationEngine {
  const now = options.now ?? ((): Date => new Date());
  const stateVersion = options.stateVersion ?? 1;
  const randomId = options.randomId ?? ((): string => randomUUID());

  type Paths = ReturnType<typeof annotationDataRootPaths>;

  async function projectState(
    state: FileAnnotationsStateV1,
    paths: Paths,
  ): Promise<FileAnnotationsStateV1> {
    const files = await Promise.all(
      state.files.map((file) => paths.document(file)),
    );
    if (new Set(files.map((file) => file.filePath)).size !== files.length)
      throw damagedStateError(
        new Error('Ambiguous annotation document paths.'),
      );
    return { ...state, files };
  }

  const readState = async (
    scope: AnnotationScope,
    paths = annotationDataRootPaths(options.dataRoot(), options.platform),
  ): Promise<FileAnnotationsStateV1> =>
    projectState(
      parseFileAnnotationsState(
        await readAnnotationStateText(options.statePath(scope)),
      ),
      paths,
    );

  const copiedBytes = new Map<string, string>();

  const keepCopyOnce = async (
    statePath: string,
    bytes: Uint8Array,
  ): Promise<boolean> => {
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (copiedBytes.get(statePath) === digest) return true;
    if (
      !(await keepDamagedAnnotationStateCopy(
        statePath,
        bytes,
        options.dataRoot(),
        options.flushDirectory,
        { platform: options.platform },
      ))
    )
      return false;
    copiedBytes.set(statePath, digest);
    return true;
  };

  const readForWrite = async (
    statePath: string,
  ): Promise<{ state: FileAnnotationsStateV1; upgrading?: Buffer }> => {
    let bytes: Buffer | null;
    try {
      bytes = await readAnnotationStateBytes(statePath);
    } catch (cause) {
      throw damagedStateError(cause);
    }
    if (bytes === null) {
      copiedBytes.delete(statePath);
      return { state: { version: 1, files: [] } };
    }
    const read = readFileAnnotationsState(bytes.toString('utf8'), stateVersion);
    const upgrading =
      read.kind === 'ok' && read.storedVersion < stateVersion
        ? bytes
        : undefined;
    if (read.kind === 'ok' && read.unreadableEntries === 0) {
      copiedBytes.delete(statePath);
      return { state: read.state, upgrading };
    }
    const copied = await keepCopyOnce(statePath, bytes);
    if (read.kind === 'damaged')
      throw damagedStateError(new Error('Unsupported file annotations state.'));
    if (!copied)
      throw damagedStateError(
        new Error('Unreadable file annotation entries could not be copied.'),
      );
    return { state: read.state, upgrading };
  };

  const mutate = async <Result>(
    scope: AnnotationScope,
    change: (
      state: FileAnnotationsStateV1,
      paths: Paths,
    ) => Promise<{
      document: StoredFileAnnotationDocument;
      result: Result;
    }>,
  ): Promise<Result> => {
    await options.admitWrite?.(scope);
    const statePath = options.statePath(scope);
    return withAnnotationStateLock(statePath, async () => {
      const { state: stored, upgrading } = await readForWrite(statePath);
      const dataRoot = options.dataRoot();
      const paths = annotationDataRootPaths(dataRoot, options.platform);
      const state = await projectState(stored, paths);
      const { document, result } = await change(state, paths);
      const persisted = replaceDocument(state, document);
      if (upgrading !== undefined)
        await keepVersionOneAnnotationStateCopy(
          statePath,
          upgrading,
          options.dataRoot(),
          options.flushDirectory,
          { platform: options.platform },
        ).catch((cause: unknown) => {
          throw unkeptCopyError(cause);
        });
      try {
        await writeAnnotationStateText(
          statePath,
          serializeFileAnnotationsState(persisted, stateVersion),
          options.dataRoot(),
          options.flushDirectory,
          { platform: options.platform },
        );
      } catch (error) {
        throw isStorageOutcomeUnknownError(error)
          ? outcomeUnknownError(error)
          : error;
      }
      return result;
    });
  };

  return {
    async readDocument(scope, filePath): Promise<StoredFileAnnotationDocument> {
      const paths = annotationDataRootPaths(
        options.dataRoot(),
        options.platform,
      );
      const state = await readState(scope, paths);
      const key = await paths.project(normalize(filePath));
      return findDocument(state, key) ?? emptyFileAnnotationDocument(key);
    },

    saveDocument(input): Promise<StoredFileAnnotationDocument> {
      return mutate(input.scope, async (state, paths) => {
        const parsed = normalizeFileAnnotationDocument(input.document);
        if (!parsed) {
          throw new Error('Invalid file annotation document.');
        }
        const incoming = await paths.document(parsed);
        const stored = findDocument(state, incoming.filePath);
        assertExpectedRevision(stored, input.expectedRevision);
        const annotationById = new Map(
          (stored?.annotations ?? []).map((annotation) => [
            annotation.id,
            annotation,
          ]),
        );
        for (const annotation of incoming.annotations) {
          annotationById.set(annotation.id, annotation);
        }
        const document: StoredFileAnnotationDocument = {
          filePath: incoming.filePath,
          revision: (stored?.revision ?? 0) + 1,
          annotations: Array.from(annotationById.values()),
          commentThreads: mergeThreads(
            stored?.commentThreads ?? [],
            incoming.commentThreads,
            input.baseCommentThreadIds,
          ),
        };
        return { document, result: document };
      });
    },

    appendAnnotations(input): Promise<StoredFileAnnotationDocument> {
      return mutate(input.scope, async (state, paths) => {
        if (typeof input.filePath !== 'string') {
          throw new Error('Invalid file annotation append request.');
        }
        const incoming = await paths.document({
          ...emptyFileAnnotationDocument(input.filePath),
          annotations: validFileAnnotations(input.annotations),
          commentThreads: validAnnotationCommentThreads(input.commentThreads),
        });
        const { filePath } = incoming;
        const stored =
          findDocument(state, filePath) ??
          emptyFileAnnotationDocument(filePath);
        assertExpectedRevision(stored, input.expectedRevision);
        const annotationIds = new Set(
          stored.annotations.map((annotation) => annotation.id),
        );
        const threadIds = new Set(
          stored.commentThreads.map((thread) => thread.id),
        );
        const document: StoredFileAnnotationDocument = {
          ...stored,
          revision: stored.revision + 1,
          annotations: [
            ...stored.annotations,
            ...incoming.annotations.filter(
              (annotation) => !annotationIds.has(annotation.id),
            ),
          ],
          commentThreads: [
            ...stored.commentThreads,
            ...incoming.commentThreads.filter(
              (thread) => !threadIds.has(thread.id),
            ),
          ],
        };
        return { document, result: document };
      });
    },

    dismissAnnotation(input): Promise<StoredFileAnnotationDocument> {
      return mutate(input.scope, async (state, paths) => {
        const filePath = await paths.project(normalize(input.filePath));
        const stored =
          findDocument(state, filePath) ??
          emptyFileAnnotationDocument(filePath);
        assertExpectedRevision(stored, input.expectedRevision);
        const document: StoredFileAnnotationDocument = {
          ...stored,
          revision: stored.revision + 1,
          annotations: stored.annotations.filter(
            (annotation) => annotation.id !== input.annotationId,
          ),
          commentThreads: stored.commentThreads.map((thread) =>
            thread.anchor.annotationId === input.annotationId
              ? {
                  ...thread,
                  anchor: { ...thread.anchor, annotationId: undefined },
                }
              : thread,
          ),
        };
        return { document, result: document };
      });
    },

    replyToThread(
      input,
    ): Promise<{ document: StoredFileAnnotationDocument; resolved: boolean }> {
      return mutate(input.scope, (state) => {
        const stored = state.files.find((entry) =>
          entry.commentThreads.some(
            (thread) =>
              thread.id === input.threadId && hasSubmittedUserComment(thread),
          ),
        );
        if (!stored) throw fileAnnotationNotFoundError();
        assertExpectedRevision(stored, input.expectedRevision);
        const reply = {
          id: randomId(),
          author: 'agent' as const,
          body: input.body,
          createdAt: now().toISOString(),
          staged: false,
        };
        const document: StoredFileAnnotationDocument = {
          ...stored,
          revision: stored.revision + 1,
          commentThreads: stored.commentThreads.map((thread) =>
            thread.id === input.threadId
              ? {
                  ...thread,
                  status: input.resolve ? 'resolved' : thread.status,
                  comments: [...thread.comments, reply],
                }
              : thread,
          ),
        };
        return Promise.resolve({
          document,
          result: { document, resolved: input.resolve },
        });
      });
    },

    async readThread(
      scope,
      threadId,
    ): Promise<StoredFileAnnotationThreadEntry> {
      const state = await readState(scope);
      for (const document of state.files) {
        const thread = document.commentThreads.find(
          (entry) => entry.id === threadId && canExposeToAgent(entry),
        );
        if (thread) {
          return {
            filePath: document.filePath,
            revision: document.revision,
            thread,
          };
        }
      }
      throw fileAnnotationNotFoundError();
    },

    async listOpenThreads(scope): Promise<StoredFileAnnotationThreadEntry[]> {
      const state = await readState(scope);
      return state.files.flatMap((document) =>
        document.commentThreads
          .filter(
            (thread) => thread.status === 'open' && canExposeToAgent(thread),
          )
          .map((thread) => ({
            filePath: document.filePath,
            revision: document.revision,
            thread,
          })),
      );
    },
  };
}
