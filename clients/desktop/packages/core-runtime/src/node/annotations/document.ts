import { normalize } from 'node:path';
import {
  StoredAnnotationCommentThreadSchema,
  StoredFileAnnotationSchema,
  type StoredAnnotationCommentThread,
  type StoredFileAnnotation,
} from '@canopy/protocol/canopy-core';

export interface StoredFileAnnotationDocument {
  filePath: string;
  revision: number;
  annotations: StoredFileAnnotation[];
  commentThreads: StoredAnnotationCommentThread[];
}

export interface FileAnnotationsStateV1 {
  version: 1;
  files: StoredFileAnnotationDocument[];
}

export type FileAnnotationsStateVersion = 1 | 2;

export function isStoredFileAnnotation(
  value: unknown,
): value is StoredFileAnnotation {
  return StoredFileAnnotationSchema.safeParse(value).success;
}

export function isStoredAnnotationCommentThread(
  value: unknown,
): value is StoredAnnotationCommentThread {
  return StoredAnnotationCommentThreadSchema.safeParse(value).success;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storedRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

export function emptyFileAnnotationDocument(
  filePath: string,
): StoredFileAnnotationDocument {
  return {
    filePath: normalize(filePath),
    revision: 0,
    annotations: [],
    commentThreads: [],
  };
}

export function validFileAnnotations(value: unknown): StoredFileAnnotation[] {
  return Array.isArray(value) ? value.filter(isStoredFileAnnotation) : [];
}

export function validAnnotationCommentThreads(
  value: unknown,
): StoredAnnotationCommentThread[] {
  return Array.isArray(value)
    ? value.filter(isStoredAnnotationCommentThread)
    : [];
}

function unreadableIn(value: unknown, valid: readonly unknown[]): number {
  if (value === undefined || value === null) return 0;
  return Array.isArray(value) ? value.length - valid.length : 1;
}

function readFileAnnotationDocument(value: unknown): {
  document: StoredFileAnnotationDocument | null;
  unreadableEntries: number;
} {
  if (!isRecord(value) || typeof value.filePath !== 'string')
    return { document: null, unreadableEntries: 1 };
  const annotations = validFileAnnotations(value.annotations);
  const commentThreads = validAnnotationCommentThreads(value.commentThreads);
  return {
    document: {
      filePath: normalize(value.filePath),
      revision: storedRevision(value.revision),
      annotations,
      commentThreads,
    },
    unreadableEntries:
      unreadableIn(value.annotations, annotations) +
      unreadableIn(value.commentThreads, commentThreads),
  };
}

export function normalizeFileAnnotationDocument(
  value: unknown,
): StoredFileAnnotationDocument | null {
  return readFileAnnotationDocument(value).document;
}

export type FileAnnotationsStateRead =
  | {
      kind: 'ok';
      state: FileAnnotationsStateV1;
      unreadableEntries: number;
      storedVersion: FileAnnotationsStateVersion;
    }
  | { kind: 'damaged' };

export function readFileAnnotationsState(
  raw: string | null,
  newest: FileAnnotationsStateVersion,
): FileAnnotationsStateRead {
  if (raw === null)
    return {
      kind: 'ok',
      state: { version: 1, files: [] },
      unreadableEntries: 0,
      storedVersion: 1,
    };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'damaged' };
  }
  if (
    !isRecord(value) ||
    (value.version !== 1 && value.version !== newest) ||
    !Array.isArray(value.files)
  ) {
    return { kind: 'damaged' };
  }
  const files: StoredFileAnnotationDocument[] = [];
  let unreadableEntries = 0;
  for (const entry of value.files) {
    const read = readFileAnnotationDocument(entry);
    unreadableEntries += read.unreadableEntries;
    if (read.document) files.push(read.document);
  }
  return {
    kind: 'ok',
    state: { version: 1, files },
    unreadableEntries,
    storedVersion: value.version === 1 ? 1 : newest,
  };
}

export function parseFileAnnotationsState(
  raw: string | null,
): FileAnnotationsStateV1 {
  const read = readFileAnnotationsState(raw, 2);
  return read.kind === 'ok' ? read.state : { version: 1, files: [] };
}

export function serializeFileAnnotationsState(
  state: FileAnnotationsStateV1,
  version: FileAnnotationsStateVersion,
): string {
  return JSON.stringify({ ...state, version }, null, 2);
}
