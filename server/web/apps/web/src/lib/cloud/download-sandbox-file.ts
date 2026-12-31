import {
  CLOUD_SESSION_FILE_DOWNLOAD_MAX_BYTES,
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { fetchBackendUrl } from '@/lib/backend-api/base';

export type CloudSandboxDownloadResult =
  | { readonly status: 'saved' }
  | { readonly status: 'cancelled' }
  | {
      readonly status: 'failed';
      readonly code?: string;
      readonly message: string;
    };

export type CloudSandboxFileResponseResult =
  | { readonly status: 'ready'; readonly response: Response }
  | { readonly status: 'cancelled' }
  | {
      readonly status: 'failed';
      readonly code?: string;
      readonly wakeAllowed?: boolean;
      readonly message: string;
    };

export type CloudSandboxWakeMode = 'auto' | 'never' | 'force';

const GENERIC_FAILURE = 'Download failed. Try again.';

export const UNREACHABLE_FAILURE = "Couldn't reach the workspace. Try again.";

export interface DownloadableResponse {
  readonly headers: Headers;
  blob(): Promise<Blob>;
}

function downloadLimitCopy(): string {
  return `Files larger than ${CLOUD_SESSION_FILE_DOWNLOAD_MAX_BYTES / (1024 * 1024)} MB cannot be downloaded.`;
}

function filenameFromResponse(
  response: DownloadableResponse,
  fallbackName: string,
): string {
  const disposition = response.headers.get('content-disposition');
  if (disposition === null) return fallbackName;
  const extended = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (extended) {
    try {
      const decoded = decodeURIComponent(extended[1].trim());
      if (decoded.length > 0) return decoded;
    } catch {}
  }
  const quoted = /filename="([^"]*)"/i.exec(disposition);
  if (quoted && quoted[1].length > 0) return quoted[1];
  return fallbackName;
}

export async function saveResponseAsDownload(
  response: DownloadableResponse,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const blob = await response.blob();
  signal?.throwIfAborted();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filenameFromResponse(response, fallbackName);
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function codeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return undefined;
  }
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function messageOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return undefined;
  }
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return undefined;
  }
  return typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : undefined;
}

function wakeAllowed(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return true;
  }
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('details' in error)) {
    return true;
  }
  const { details } = error;
  return !(
    typeof details === 'object' &&
    details !== null &&
    'wakeAllowed' in details &&
    details.wakeAllowed === false
  );
}

interface DownloadFailure {
  readonly status: number;
  readonly body: unknown;
}

function failureCopy(failure: DownloadFailure): string {
  switch (codeOf(failure.body)) {
    case 'SANDBOX_NOT_READY':
      return 'The workspace is still starting up. Try again in a moment.';
    case 'SANDBOX_STOPPING':
      return 'The workspace is shutting down. Try again in a moment.';
    case 'SANDBOX_SESSION_EXPIRED':
      return 'This workspace has expired, so its files are no longer available.';
    case 'FILE_TOO_LARGE':
      return downloadLimitCopy();
    case 'FILE_NOT_FOUND':
      return 'That file no longer exists in the workspace.';
    case 'PATH_IS_DIRECTORY':
      return 'Folders cannot be downloaded.';
    case 'PATH_NOT_FILE':
      return 'Only regular files can be downloaded.';
    default:
      if (failure.status === 402) {
        return messageOf(failure.body) ?? GENERIC_FAILURE;
      }
      return failure.status >= 500 ? UNREACHABLE_FAILURE : GENERIC_FAILURE;
  }
}

export async function downloadCloudSandboxFile(args: {
  readonly chatId: string;
  readonly relativePath: string;
  readonly signal?: AbortSignal;
}): Promise<CloudSandboxDownloadResult> {
  const fetched = await fetchCloudSandboxFileResponse(args);
  if (fetched.status === 'cancelled') return fetched;
  if (fetched.status === 'failed') {
    return {
      status: 'failed',
      ...(fetched.code === undefined ? {} : { code: fetched.code }),
      message: fetched.message,
    };
  }
  try {
    await saveResponseAsDownload(
      fetched.response,
      args.relativePath.split('/').pop() ?? args.relativePath,
    );
    return { status: 'saved' };
  } catch (error) {
    if (isAbort(error)) return { status: 'cancelled' };
    return { status: 'failed', message: GENERIC_FAILURE };
  }
}

export async function fetchCloudSandboxFileResponse(args: {
  readonly chatId: string;
  readonly relativePath: string;
  readonly signal?: AbortSignal;
  readonly wake?: CloudSandboxWakeMode;
}): Promise<CloudSandboxFileResponseResult> {
  const mode = args.wake ?? 'auto';
  const request = (wake: boolean): Promise<Response> => {
    if (args.signal?.aborted) {
      return Promise.reject(
        new DOMException('File request aborted.', 'AbortError'),
      );
    }
    const query = new URLSearchParams({ path: args.relativePath });
    query.set('wake', String(wake));
    return fetchBackendUrl(
      `/cloud/chats/${encodeURIComponent(args.chatId)}/files/download?${query.toString()}`,
      {
        method: 'GET',
        headers: wake
          ? { [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE }
          : {},
        ...(args.signal === undefined ? {} : { signal: args.signal }),
      },
    );
  };
  const probe = async (): Promise<Response> => {
    try {
      const first = await request(false);
      if (first.status < 500) return first;
      await first.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (args.signal?.aborted || isAbort(error)) throw error;
    }
    return request(false);
  };
  try {
    if (mode !== 'force') {
      const first = await probe();
      if (first.ok) return { status: 'ready', response: first };
      const body: unknown = await first.json().catch(() => null);
      const allowed = wakeAllowed(body);
      if (
        mode === 'never' ||
        codeOf(body) !== 'SANDBOX_NOT_READY' ||
        !allowed
      ) {
        return {
          status: 'failed',
          code: codeOf(body),
          wakeAllowed: allowed,
          message: failureCopy({ status: first.status, body }),
        };
      }
    }
    const woken = await request(true);
    if (woken.ok) return { status: 'ready', response: woken };
    const wokenBody: unknown = await woken.json().catch(() => null);
    return {
      status: 'failed',
      code: codeOf(wokenBody),
      message: failureCopy({
        status: woken.status,
        body: wokenBody,
      }),
    };
  } catch (error) {
    if (args.signal?.aborted || isAbort(error)) return { status: 'cancelled' };
    return { status: 'failed', message: UNREACHABLE_FAILURE };
  }
}
