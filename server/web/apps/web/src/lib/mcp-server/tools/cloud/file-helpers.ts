import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { CloudSessionFileEntry } from '@canopy/protocol/cloud-session';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CANONICAL_UUID_PATTERN } from '@/lib/oauth-server/contract';
import {
  TOOL_RESULT_MAX_BYTES,
  toolError,
  type ToolError,
} from '../../tool-errors';
import {
  cloudSafeName,
  isSandboxRelativePath,
  mapCloudReadError,
} from './common';

export const CLOUD_FILE_LIST_MAX_ENTRIES = 2000;
export const cloudFileIdSchema = z.uuid().regex(CANONICAL_UUID_PATTERN);

export const cloudFileCursorAfterSchema = z.strictObject({
  kind: z.enum(['file', 'directory']),
  name: z.string().min(1).max(255),
  localId: z.string().min(1),
});

export const cloudFileCursorPayloadSchema = z.strictObject({
  parentFileId: cloudFileIdSchema.nullable(),
  after: cloudFileCursorAfterSchema,
});

export type CloudFileCursorAfter = z.infer<typeof cloudFileCursorAfterSchema>;

export type SafeCloudFileListingEntry = {
  readonly localId: string;
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly sizeBytes: number | null;
};

export function compareCloudFileCursorAfter(
  left: CloudFileCursorAfter,
  right: CloudFileCursorAfter,
): number {
  if (left.kind !== right.kind) {
    return left.kind === 'directory' ? -1 : 1;
  }
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  if (left.localId !== right.localId) {
    return left.localId < right.localId ? -1 : 1;
  }
  return 0;
}

export function safeDirectCloudFileEntries(
  entries: readonly CloudSessionFileEntry[],
  parentPath: string,
): SafeCloudFileListingEntry[] {
  if (parentPath !== '.' && !isSandboxRelativePath(parentPath)) return [];

  const parentPrefix = parentPath === '.' ? '' : `${parentPath}/`;
  const localIds = new Set<string>();
  const safeEntries: SafeCloudFileListingEntry[] = [];

  for (const entry of entries) {
    if (entry.type !== 'file' && entry.type !== 'directory') continue;
    if (!isSandboxRelativePath(entry.path)) continue;
    if (!entry.path.startsWith(parentPrefix)) continue;

    const name = entry.path.slice(parentPrefix.length);
    if (name.length === 0 || name.includes('/')) continue;
    if (localIds.has(entry.path)) continue;
    localIds.add(entry.path);

    const sizeBytes =
      entry.type === 'directory' ||
      entry.size === null ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
        ? null
        : entry.size;
    safeEntries.push({
      localId: entry.path,
      name: cloudSafeName(name, 'file', 255),
      kind: entry.type,
      sizeBytes,
    });
  }

  safeEntries.sort(compareCloudFileCursorAfter);

  return safeEntries;
}

export function mapCloudFileReadError(
  error: unknown,
  messages: { readonly notFound: string; readonly unavailable: string },
): ToolError {
  if (
    error instanceof CoreApiError &&
    (error.code === 'SANDBOX_NOT_READY' ||
      (error.status === 404 && error.code === 'NOT_FOUND'))
  ) {
    return toolError(
      'failed_precondition',
      "This task's files aren't available yet.",
    );
  }

  try {
    return mapCloudReadError(error, messages);
  } catch {
    return toolError('unavailable', messages.unavailable);
  }
}

function utf8Prefix(value: string, maxBytes: number): string {
  let byteLength = 0;
  let codeUnitLength = 0;

  for (const codePoint of value) {
    const codePointBytes = Buffer.byteLength(codePoint, 'utf8');
    if (byteLength + codePointBytes > maxBytes) break;
    byteLength += codePointBytes;
    codeUnitLength += codePoint.length;
  }

  return value.slice(0, codeUnitLength);
}

function serializedBytesWithinBudget(
  baseOutput: Readonly<Record<string, unknown>>,
  content: string,
): boolean {
  const serialized = JSON.stringify({ ...baseOutput, content });
  return (
    serialized !== undefined &&
    Buffer.byteLength(serialized, 'utf8') < TOOL_RESULT_MAX_BYTES - 1024
  );
}

export function boundCloudFileReadContent(
  content: string,
  maxBytes: number,
  baseOutput: Readonly<Record<string, unknown>>,
): { readonly content: string; readonly truncated: boolean } {
  const byteLimitedContent = utf8Prefix(content, maxBytes);
  if (serializedBytesWithinBudget(baseOutput, byteLimitedContent)) {
    return {
      content: byteLimitedContent,
      truncated: byteLimitedContent !== content,
    };
  }

  const codePoints = Array.from(byteLimitedContent);
  let lower = 0;
  let upper = codePoints.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    const candidate = codePoints.slice(0, middle).join('');
    if (serializedBytesWithinBudget(baseOutput, candidate)) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }

  const boundedContent = codePoints.slice(0, lower).join('');
  return {
    content: boundedContent,
    truncated: boundedContent !== content,
  };
}
