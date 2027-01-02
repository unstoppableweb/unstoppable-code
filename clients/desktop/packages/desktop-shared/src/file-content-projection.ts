import type { WorkerFilesystemFileReadResult } from '@canopy/protocol/canopy-core';
import type { FileContentCanonicalRead, FileContentResponse } from './types';

export interface FileContentRead {
  readonly result: WorkerFilesystemFileReadResult;
  readonly modifiedAtMs: number;
}

export function missingFileContent(filename: string): FileContentResponse {
  return {
    kind: 'missing',
    content: '',
    filename,
    sizeBytes: 0,
    truncated: false,
    modifiedAtMs: 0,
  };
}

export function projectLegacyFileContent(
  read: FileContentRead,
): FileContentResponse {
  const { result, modifiedAtMs } = read;
  const common = {
    filename: result.name,
    sizeBytes: result.sizeBytes,
    modifiedAtMs,
  };
  if (result.contentKind === 'image' && result.mediaType !== undefined)
    return {
      kind: 'image',
      content: `data:${result.mediaType};base64,${result.content}`,
      truncated: false,
      ...common,
    };
  if (result.contentKind === 'image' || result.contentKind === 'unsupported')
    return { kind: 'unsupported', content: '', truncated: false, ...common };
  return {
    kind: result.contentKind,
    content: result.content,
    truncated: result.truncated,
    ...common,
  };
}

export function canonicalFileContent(
  result: WorkerFilesystemFileReadResult,
): FileContentCanonicalRead {
  return {
    fileRootId: result.fileRootId,
    relativePath: result.relativePath,
    name: result.name,
    contentKind: result.contentKind,
    sizeBytes: result.sizeBytes,
    returnedBytes: result.returnedBytes,
    truncated: result.truncated,
    modifiedAt: result.modifiedAt,
    version: result.version,
    ...(result.mediaType !== undefined && { mediaType: result.mediaType }),
  };
}
