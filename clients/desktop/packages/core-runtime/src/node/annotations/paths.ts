import { createHash } from 'node:crypto';
import * as nodePath from 'node:path';
import {
  ANNOTATION_ERROR_CODES,
  AnnotationFileRefSchema,
  isHostAbsolutePath,
  type AnnotationCommentThread,
  type AnnotationEntityPath,
  type AnnotationFileRef,
  type AnnotationHostFile,
  type AnnotationScope,
  type CanonicalFileAnnotationDocument,
  type FileAnnotation,
  type StoredAnnotationCommentThread,
  type StoredFileAnnotation,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { StoredFileAnnotationDocument } from './document';
import type { StoredFileAnnotationThreadEntry } from './engine';

export interface AnnotationFileRoot {
  id: string;
  absolutePath: string;
}

type PathModule = Pick<
  typeof nodePath,
  'isAbsolute' | 'join' | 'normalize' | 'relative' | 'sep'
>;

interface HostHandle {
  scopeKey: string;
  hostPath: string;
}

const hostHandles = new Map<string, HostHandle>();

function scopeKey(scope: AnnotationScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

function hostHandle(key: string, hostPath: string): string {
  const digest = createHash('sha256')
    .update(`${key}\0${hostPath}`)
    .digest('hex');
  return `h-${digest.slice(0, 32)}`;
}

function fileNotInScope(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: ANNOTATION_ERROR_CODES.NOT_FOUND,
    message: 'The annotated file is not available in this scope.',
    details: { reason: 'NOT_FOUND' },
    retry: { kind: 'never' },
  });
}

export function takeAnnotationHostFiles(
  scope: AnnotationScope,
  files: readonly AnnotationHostFile[],
): void {
  const key = scopeKey(scope);
  for (const { handle, path } of files)
    if (handle !== hostHandle(key, path))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'A file handle does not belong to its path.',
        retry: { kind: 'never' },
      });
  for (const { handle, path } of files)
    hostHandles.set(handle, { scopeKey: key, hostPath: path });
}

export function annotationHostFiles(
  scope: AnnotationScope,
  value: unknown,
): AnnotationHostFile[] {
  const key = scopeKey(scope);
  const found = new Map<string, AnnotationHostFile>();
  JSON.stringify(value, (_name, part: unknown) => {
    const ref = AnnotationFileRefSchema.safeParse(part);
    if (ref.success && ref.data.kind === 'host') {
      const { handle } = ref.data;
      const known = hostHandles.get(handle);
      if (known?.scopeKey === key)
        found.set(handle, { handle, path: known.hostPath });
    }
    return part;
  });
  return [...found.values()];
}

export interface AnnotationPathProjection {
  fileRef(hostPath: string): AnnotationFileRef;
  entityPath(recorded: string): AnnotationEntityPath;
  resolveFile(ref: AnnotationFileRef): string;
  resolveEntityPath(value: AnnotationEntityPath): string;
}

export function createAnnotationPathProjection(
  scope: AnnotationScope,
  roots: readonly AnnotationFileRoot[],
  paths: PathModule = nodePath,
): AnnotationPathProjection {
  const key = scopeKey(scope);
  const isWin32 = paths.sep === '\\';
  const usable = roots
    .filter(
      (root) =>
        root.id.length > 0 &&
        root.id.length <= 512 &&
        paths.isAbsolute(root.absolutePath),
    )
    .map((root) =>
      isWin32
        ? { ...root, absolutePath: paths.normalize(root.absolutePath) }
        : root,
    )
    .sort(
      (left, right) => right.absolutePath.length - left.absolutePath.length,
    );
  const byId = new Map<string, AnnotationFileRoot>();
  for (const root of [...usable].reverse()) byId.set(root.id, root);

  const resolveRootPath = (rootId: string, path: string): string | null => {
    const root = byId.get(rootId);
    if (!root || (paths.sep === '\\' && path.includes('\\'))) return null;
    const resolved = paths.join(root.absolutePath, ...path.split('/'));
    const relative = paths.relative(root.absolutePath, resolved);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${paths.sep}`) ||
      paths.isAbsolute(relative)
    ) {
      return null;
    }
    return resolved;
  };

  const alignWinDriveLetter = (target: string, rootPath: string): string => {
    if (
      isWin32 &&
      target.length >= 2 &&
      rootPath.length >= 2 &&
      target[1] === ':' &&
      rootPath[1] === ':' &&
      target[0].toLowerCase() === rootPath[0].toLowerCase() &&
      target[0] !== rootPath[0]
    ) {
      return `${rootPath[0]}${target.slice(1)}`;
    }
    return target;
  };

  const rootRef = (hostPath: string): AnnotationFileRef | null => {
    if (!paths.isAbsolute(hostPath)) return null;
    const normalized =
      isWin32 && !hostPath.split(/[\\/]/).includes('..')
        ? paths.normalize(hostPath)
        : hostPath;
    for (const root of usable) {
      const target = alignWinDriveLetter(normalized, root.absolutePath);
      const relative = paths.relative(root.absolutePath, target);
      if (
        relative === '' ||
        relative === '..' ||
        relative.startsWith(`..${paths.sep}`) ||
        paths.isAbsolute(relative)
      ) {
        continue;
      }
      const candidate = AnnotationFileRefSchema.safeParse({
        kind: 'root',
        rootId: root.id,
        path: relative.split(paths.sep).join('/'),
      });
      if (
        candidate.success &&
        candidate.data.kind === 'root' &&
        resolveRootPath(candidate.data.rootId, candidate.data.path) === target
      ) {
        return candidate.data;
      }
    }
    return null;
  };

  const fileRef = (hostPath: string): AnnotationFileRef => {
    const ref = rootRef(hostPath);
    if (ref) return ref;
    const handle = hostHandle(key, hostPath);
    hostHandles.set(handle, { scopeKey: key, hostPath });
    return { kind: 'host', handle };
  };

  const resolveFile = (ref: AnnotationFileRef): string => {
    if (ref.kind === 'root') {
      const resolved = resolveRootPath(ref.rootId, ref.path);
      if (resolved === null) throw fileNotInScope();
      return resolved;
    }
    const entry = hostHandles.get(ref.handle);
    if (!entry || entry.scopeKey !== key) throw fileNotInScope();
    return entry.hostPath;
  };

  return {
    fileRef,
    entityPath: (recorded) =>
      isHostAbsolutePath(recorded) ? fileRef(recorded) : recorded,
    resolveFile,
    resolveEntityPath: (value) =>
      typeof value === 'string' ? value : resolveFile(value),
  };
}

export function toPortableAnnotation(
  annotation: StoredFileAnnotation,
  projection: AnnotationPathProjection,
): FileAnnotation {
  return {
    ...annotation,
    filePath: projection.entityPath(annotation.filePath),
  };
}

export function toPortableThread(
  thread: StoredAnnotationCommentThread,
  projection: AnnotationPathProjection,
): AnnotationCommentThread {
  const { filePath, ...anchor } = thread.anchor;
  return {
    ...thread,
    anchor:
      typeof filePath === 'string'
        ? { ...anchor, filePath: projection.entityPath(filePath) }
        : thread.anchor,
  };
}

export function toStoredAnnotation(
  annotation: FileAnnotation,
  projection: AnnotationPathProjection,
): StoredFileAnnotation {
  return {
    ...annotation,
    filePath: projection.resolveEntityPath(annotation.filePath),
  };
}

export function toStoredThread(
  thread: AnnotationCommentThread,
  projection: AnnotationPathProjection,
): StoredAnnotationCommentThread {
  const { filePath, ...anchor } = thread.anchor;
  return {
    ...thread,
    anchor:
      filePath === undefined
        ? anchor
        : { ...anchor, filePath: projection.resolveEntityPath(filePath) },
  };
}

export function toPortableDocument(
  document: StoredFileAnnotationDocument,
  projection: AnnotationPathProjection,
): CanonicalFileAnnotationDocument {
  return {
    file: projection.fileRef(document.filePath),
    revision: document.revision,
    annotations: document.annotations.map((annotation) =>
      toPortableAnnotation(annotation, projection),
    ),
    commentThreads: document.commentThreads.map((thread) =>
      toPortableThread(thread, projection),
    ),
  };
}

export function toPortableThreadEntry(
  entry: StoredFileAnnotationThreadEntry,
  projection: AnnotationPathProjection,
): {
  file: AnnotationFileRef;
  revision: number;
  thread: AnnotationCommentThread;
} {
  return {
    file: projection.fileRef(entry.filePath),
    revision: entry.revision,
    thread: toPortableThread(entry.thread, projection),
  };
}
