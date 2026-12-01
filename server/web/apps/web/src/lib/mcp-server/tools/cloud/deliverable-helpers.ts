import { Buffer } from 'node:buffer';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudChatDeliverableError } from '@/lib/cloud/cloud-chat-deliverables';
import { cloudSafeName, mapCloudReadError } from './common';
import {
  TOOL_RESULT_MAX_BYTES,
  toolError,
  type ToolError,
} from '../../tool-errors';

const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u;
const TEXT_SUCCESS_SUMMARY = 'Read deliverable content.';

export type BoundedDeliverableBytes = {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
  readonly clippedAtReadBound: boolean;
};

export type DecodedDeliverableContent = {
  readonly content: string | null;
  readonly binary: boolean;
  readonly truncated: boolean;
};

export function safeDeliverableFilename(
  value: string | null,
  fallback: string | null,
): string | null {
  if (value === null) return fallback;

  const basename = value.split(/[\\/]/u).at(-1);
  if (
    basename === undefined ||
    basename.length === 0 ||
    basename === '.' ||
    basename === '..'
  ) {
    return fallback;
  }

  const safeName = cloudSafeName(basename, '', 255);
  return safeName.length > 0 ? safeName : fallback;
}

export function safeDeliverableMediaType(value: string | null): string | null {
  if (value === null) return null;

  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType !== undefined &&
    mediaType.length <= 255 &&
    MEDIA_TYPE_PATTERN.test(mediaType)
    ? mediaType
    : null;
}

export function deliverableMediaTypeForList(value: string): string {
  return safeDeliverableMediaType(value) ?? 'application/octet-stream';
}

export function deliverableFilenameFromHeader(
  value: string | null,
): string | null {
  if (value === null) return null;

  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]*)/iu.exec(
    value,
  );
  if (extended !== null) {
    const encoded = unquoteHeaderValue(extended[1]?.trim() ?? '');
    try {
      const decoded = decodeURIComponent(encoded);
      const filename = safeDeliverableFilename(decoded, null);
      if (filename !== null) return filename;
    } catch {
      // A malformed extended filename is ignored in favor of a plain filename.
    }
  }

  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/iu.exec(
    value,
  );
  const raw = plain?.[1] ?? plain?.[2];
  if (raw === undefined) return null;
  const unescaped = raw.replace(/\\(["\\])/gu, '$1').trim();
  return safeDeliverableFilename(unescaped, null);
}

function unquoteHeaderValue(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

export function contentLengthBytes(value: string | null): number | null {
  if (value === null || !/^\d+$/u.test(value)) return null;
  const size = Number(value);
  return Number.isSafeInteger(size) ? size : null;
}

export function isTextDeliverableMediaType(mediaType: string | null): boolean {
  if (mediaType === null) return false;

  const [type, subtype] = mediaType.split('/');
  if (type === 'text') return true;
  if (subtype === undefined) return false;

  return (
    subtype === 'json' ||
    subtype === 'xml' ||
    subtype === 'csv' ||
    subtype === 'markdown' ||
    subtype === 'x-markdown' ||
    subtype === 'yaml' ||
    subtype === 'x-yaml' ||
    subtype.endsWith('+json') ||
    subtype.endsWith('+xml')
  );
}

export async function readBoundedDeliverableBytes(
  response: Response,
  maxBytes: number,
): Promise<BoundedDeliverableBytes> {
  const maximumReadBytes = maxBytes + 4;
  const collected = new Uint8Array(maximumReadBytes);
  if (response.body === null) {
    return {
      bytes: collected.subarray(0, 0),
      truncated: false,
      clippedAtReadBound: false,
    };
  }

  const reader = response.body.getReader();
  let length = 0;
  let clippedAtReadBound = false;
  try {
    while (length < maximumReadBytes) {
      const result = await reader.read();
      if (result.done) break;

      const remaining = maximumReadBytes - length;
      const copiedLength = Math.min(result.value.byteLength, remaining);
      collected.set(result.value.subarray(0, copiedLength), length);
      length += copiedLength;
      if (
        copiedLength < result.value.byteLength ||
        length === maximumReadBytes
      ) {
        clippedAtReadBound = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    bytes: collected.subarray(0, length),
    truncated: length > maxBytes,
    clippedAtReadBound,
  };
}

function utf8SafePrefixLength(bytes: Uint8Array, maxBytes: number): number {
  if (bytes.byteLength <= maxBytes) return bytes.byteLength;

  let prefixLength = maxBytes;
  while (
    prefixLength > 0 &&
    (bytes[prefixLength] ?? 0) >= 0x80 &&
    (bytes[prefixLength] ?? 0) <= 0xbf
  ) {
    prefixLength -= 1;
  }
  return prefixLength;
}

export function decodeDeliverableUtf8(
  bytes: Uint8Array,
  maxBytes: number,
  clippedAtReadBound: boolean,
): DecodedDeliverableContent {
  try {
    const validator = new TextDecoder('utf-8', { fatal: true });
    if (clippedAtReadBound) {
      validator.decode(bytes, { stream: true });
    } else {
      validator.decode(bytes);
    }

    const prefix = bytes.subarray(0, utf8SafePrefixLength(bytes, maxBytes));
    const content = new TextDecoder('utf-8', { fatal: true }).decode(prefix);
    return {
      content,
      binary: false,
      truncated: bytes.byteLength > maxBytes,
    };
  } catch {
    return {
      content: null,
      binary: true,
      truncated: bytes.byteLength > maxBytes,
    };
  }
}

export function fitDeliverableTextToResult(
  content: string,
  structuredContentWithoutText: Readonly<Record<string, unknown>>,
  wasTruncated: boolean,
): { readonly content: string; readonly truncated: boolean } {
  const fits = (candidate: string, truncated: boolean): boolean => {
    const result = {
      content: [{ type: 'text', text: TEXT_SUCCESS_SUMMARY }],
      structuredContent: {
        ...structuredContentWithoutText,
        content: candidate,
        truncated,
      },
      isError: false,
    };
    return (
      Buffer.byteLength(JSON.stringify(result), 'utf8') < TOOL_RESULT_MAX_BYTES
    );
  };

  if (fits(content, wasTruncated)) return { content, truncated: wasTruncated };

  const codePoints = Array.from(content);
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = codePoints.slice(0, middle).join('');
    if (fits(candidate, true)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  return { content: codePoints.slice(0, low).join(''), truncated: true };
}

export function deliverableReadError(error: unknown): ToolError {
  const messages = {
    notFound: 'This deliverable was not found.',
    unavailable: 'Deliverables could not be loaded.',
  };
  if (
    (error instanceof CoreApiError && error.status === 404) ||
    (error instanceof CloudChatDeliverableError && error.status === 404)
  ) {
    return toolError('not_found', messages.notFound);
  }

  try {
    return mapCloudReadError(error, messages);
  } catch {
    return toolError('unavailable', messages.unavailable);
  }
}
