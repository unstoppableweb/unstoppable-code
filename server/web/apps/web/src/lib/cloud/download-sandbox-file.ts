import {
  CLOUD_SESSION_FILE_DOWNLOAD_MAX_BYTES,
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { fetchBackendUrl } from '@/lib/backend-api/base';

/**
 * Outcome of a browser-initiated download. Cancellation is a first-class,
 * non-error result: an aborted request (tab navigation, a second click
 * superseding the first) must not leave stale failure copy on screen.
 */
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

/**
 * How a byte fetch treats a dormant sandbox.
 * - `auto`: probe without waking, then wake once if the sandbox is asleep and
 *   wakeable (today's behavior; the click is the deliberate paid act).
 * - `never`: probe only. The caller decides what a sleeping sandbox means.
 * - `force`: skip the probe and wake now. Only correct after a `never` probe
 *   already proved the sandbox is asleep and wakeable, otherwise it would 402
 *   a zero-credit user for a sandbox that is already running.
 */
export type CloudSandboxWakeMode = 'auto' | 'never' | 'force';

const GENERIC_FAILURE = 'Download failed. Try again.';

/**
 * The no-wake probe failed at the server or transport (5xx, or fetch
 * rejected). A 5xx does not establish whether Core processed the read.
 * Distinct from GENERIC_FAILURE so the user is told the workspace was
 * unreachable rather than that their file is broken.
 */
export const UNREACHABLE_FAILURE = "Couldn't reach the workspace. Try again.";

/**
 * The subset of `Response` a saved download consumes. Declared structurally so
 * the helper states what it actually needs — a real `fetch` response satisfies
 * it, and a DOM-only test can exercise the save path without a whole Fetch API.
 */
export interface DownloadableResponse {
  readonly headers: Headers;
  blob(): Promise<Blob>;
}

function downloadLimitCopy(): string {
  return `Files larger than ${CLOUD_SESSION_FILE_DOWNLOAD_MAX_BYTES / (1024 * 1024)} MB cannot be downloaded.`;
}

/**
 * Reads the server's filename from `Content-Disposition`, preferring the
 * RFC 5987 `filename*` form the download routes emit (it is the only one that
 * survives non-ASCII names) and falling back to the quoted `filename` and then
 * to the caller's own name.
 */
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
    } catch {
      // A malformed percent-escape is not worth failing a download over.
    }
  }
  const quoted = /filename="([^"]*)"/i.exec(disposition);
  if (quoted && quoted[1].length > 0) return quoted[1];
  return fallbackName;
}

/**
 * Saves an already-fetched response to disk through a transient object URL.
 * Shared by every authenticated download surface: the bytes arrive over a
 * `fetch` that could carry headers a plain `<a download>` navigation cannot.
 */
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
    // Deferred: revoking synchronously after click() cancels or truncates the
    // download in some browsers.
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

/** Mirrors the Files tab's rule: only an explicit `false` forbids a wake. */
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
      // Transient like SANDBOX_NOT_READY, but the opposite direction: the
      // sandbox is on its way down and can be materialized again afterwards.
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
      // Billing copy is server-authored (it names the actual shortfall), so
      // pass it through rather than restating it here.
      if (failure.status === 402) {
        return messageOf(failure.body) ?? GENERIC_FAILURE;
      }
      return failure.status >= 500 ? UNREACHABLE_FAILURE : GENERIC_FAILURE;
  }
}

/**
 * Downloads one file from a cloud chat's session sandbox (REG-2871).
 *
 * A `fetch` + blob rather than a plain `<a download>`: the wake header the
 * route requires cannot be set on a navigation, and a fetch is what makes the
 * coded 402/409/413 failures presentable instead of a blank error tab. Memory
 * stays bounded by the server-side 100 MiB cap.
 */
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

/**
 * Fetch a sandbox file without consuming its body. Preview and Download share
 * the exact no-wake -> explicit-wake transition while choosing independently
 * whether to stream bounded bytes or save the response as a blob.
 */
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
        // Only the waking request carries the proof header; the route requires
        // it exactly when `wake=true`.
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
    // Two-phase, mirroring the Files tab's `attemptAutoWake`: never ask to wake
    // up front. The server runs its spendability check whenever `wake=true`, so
    // an unconditional wake would 402 a zero-credit user even for a sandbox that
    // is already running and would bill nothing.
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
    // Dormant and wakeable: the click is the deliberate act that justifies the
    // billable resume. The runtime's idle sweep stops it again afterwards.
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
