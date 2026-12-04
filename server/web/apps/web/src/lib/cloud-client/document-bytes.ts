import {
  cloudWorkspaceFileContentUrl,
  reportCloudWorkspaceFileUnavailable,
} from './cloud-workspace-files';
import {
  cloudDeliverableContentPath,
  DELIVERABLES_DIRECTORY,
  parseDeliverableLocator,
  type CloudDeliverableFile,
} from './cloud-deliverables';
import {
  findDurableDeliverable,
  isSandboxNotAwakeCode,
  type DeliverableTreeChat,
} from './deliverables-fallback';
import {
  cloudSandboxWorkspacePath,
  classifyCloudFileRootId,
  parseCloudChatAttachmentRelativePath,
  parseCloudWorkspaceFileRelativePath,
} from '@canopy/protocol/cloud-session';
import { documentPreviewMaxBytes } from '@canopy/protocol/document-preview';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import type { FileDocumentBytesResult } from '@canopy/ui-app';
import {
  fetchCloudSandboxFileResponse,
  isAbort,
  type CloudSandboxFileResponseResult,
} from '@/lib/cloud/download-sandbox-file';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';

function abortError(): DOMException {
  return new DOMException('Document preview was aborted.', 'AbortError');
}

/** The attachment routes report failures as `{ error: string }`. */
function attachmentFailureMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return undefined;
  }
  const { error } = body;
  return typeof error === 'string' && error.length > 0 ? error : undefined;
}

function validContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (raw === null || !/^(0|[1-9]\d*)$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

async function boundedResponseBytes(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<FileDocumentBytesResult> {
  const declaredLength = validContentLength(response.headers);
  if (declaredLength !== null && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'too-large', maxBytes };
  }
  if (signal.aborted) throw abortError();
  if (response.body === null) {
    return { status: 'ready', bytes: new ArrayBuffer(0) };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelForAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancelForAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw abortError();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { status: 'too-large', maxBytes };
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancelForAbort);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: 'ready', bytes: bytes.buffer };
}

export interface ResolveCloudDocumentOptions {
  /**
   * Chats whose durable deliverables may stand in for a live
   * `deliverables/<sessionId>/<filename>` path while the sandbox sleeps.
   * Absent or empty keeps the plain probe-then-wake behavior.
   */
  readonly savedCopyChats?: readonly DeliverableTreeChat[];
  /** Called once when the returned bytes are the durable copy, not the working file. */
  readonly onSavedCopy?: () => void;
  /** With the web core client on, the saved copies are listed over it (CAN-6093). */
  readonly webCore?: WebCoreConnection | null;
}

function isLiveDeliverablePath(relativePath: string): boolean {
  const segments = relativePath.split('/');
  return (
    segments.length === 3 &&
    segments[0] === DELIVERABLES_DIRECTORY &&
    segments[1] !== '.by-id' &&
    segments[2].length > 0
  );
}

function sandboxFailure(
  result: Extract<CloudSandboxFileResponseResult, { status: 'failed' }>,
  maxBytes: number,
): FileDocumentBytesResult {
  return result.code === 'FILE_TOO_LARGE'
    ? { status: 'too-large', maxBytes }
    : { status: 'failed', message: result.message };
}

export async function resolveCloudDocumentBytes(
  request: RemoteControlFileReadPayload,
  signal: AbortSignal,
  savedFile?: CloudDeliverableFile,
  options?: ResolveCloudDocumentOptions,
): Promise<FileDocumentBytesResult> {
  if (signal.aborted) throw abortError();
  // Every root's relative path ends with the file name, so its extension
  // picks the budget (videos get the larger one); a saved copy's MIME type
  // also counts, since it alone can make an extensionless file a video.
  const maxBytes = documentPreviewMaxBytes(
    request.relativePath,
    savedFile?.mediaType,
  );
  const root = classifyCloudFileRootId(request.fileRootLocalId ?? '');
  if (root?.kind === 'workspace-files') {
    const locator = parseCloudWorkspaceFileRelativePath(request.relativePath);
    if (
      locator === null ||
      root.workspaceLocalId !== request.projectId ||
      root.worktreeLocalId !== request.worktreeId
    )
      return { status: 'failed' };
    try {
      const response = await safeFetch(
        cloudWorkspaceFileContentUrl(
          request.projectId,
          locator.fileId,
          locator.versionId,
        ),
        { method: 'GET', credentials: 'include', signal },
      );
      if (!response.ok && (response.status === 404 || response.status === 410))
        reportCloudWorkspaceFileUnavailable(request.projectId, locator.fileId);
      if (!response.ok)
        return {
          status: 'failed',
          message:
            response.status === 404 || response.status === 410
              ? 'Saved copy is no longer available.'
              : 'Workspace file request failed.',
        };
      return await boundedResponseBytes(response, signal, maxBytes);
    } catch (error) {
      if (signal.aborted || isAbort(error)) throw abortError();
      return { status: 'failed' };
    }
  }
  if (root === null || root.chatId === null || root.kind === 'artifacts') {
    return { status: 'failed' };
  }

  let response: Response;
  // A repository root's paths sit under its mount (CAN-6093 A2): only the
  // workspace's own deliverables folder is the chat's.
  const workspacePath = cloudSandboxWorkspacePath(
    request.fileRootLocalId ?? '',
    request.relativePath,
  );
  const savedLocator = parseDeliverableLocator(workspacePath);
  if (
    root.kind === 'sandbox' &&
    (savedLocator !== null || workspacePath.startsWith('deliverables/.by-id/'))
  ) {
    if (
      savedLocator === null ||
      savedFile === undefined ||
      savedFile.chatId !== savedLocator.chatId ||
      savedFile.deliverableId !== savedLocator.deliverableId ||
      savedFile.filename !== savedLocator.filename
    )
      return { status: 'failed' };
    if (savedFile.sizeBytes > maxBytes) {
      return { status: 'too-large', maxBytes };
    }
    try {
      response = await fetchBackendUrl(
        await cloudDeliverableContentPath(
          savedLocator.chatId,
          savedLocator.deliverableId,
          options?.webCore ?? null,
          signal,
        ),
        { method: 'GET', signal },
      );
      if (signal.aborted) throw abortError();
      if (!response.ok) return { status: 'failed' };
      return await boundedResponseBytes(response, signal, maxBytes);
    } catch (error) {
      if (
        signal.aborted ||
        isAbort(error) ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        throw abortError();
      return { status: 'failed' };
    }
  }
  if (root.kind === 'attachments') {
    const attachment = parseCloudChatAttachmentRelativePath(
      request.relativePath,
    );
    if (attachment === null) return { status: 'failed' };
    try {
      response = await fetchBackendUrl(
        `/cloud/chats/${encodeURIComponent(root.chatId)}/attachments/${encodeURIComponent(attachment.attachmentId)}/content`,
        { method: 'GET', signal },
      );
    } catch (error) {
      if (
        signal.aborted ||
        isAbort(error) ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        throw abortError();
      return { status: 'failed' };
    }
    if (!response.ok) {
      // Reading the body both drains the connection and surfaces the
      // server-authored reason (billing copy, expiry) like the sandbox leg.
      const body: unknown = await response.json().catch(() => null);
      return { status: 'failed', message: attachmentFailureMessage(body) };
    }
  } else {
    const chats = options?.savedCopyChats ?? [];
    if (isLiveDeliverablePath(workspacePath) && chats.length > 0) {
      const probe = await fetchCloudSandboxFileResponse({
        chatId: root.chatId,
        relativePath: workspacePath,
        signal,
        wake: 'never',
      });
      if (probe.status === 'cancelled') throw abortError();
      if (probe.status === 'ready') {
        return boundedResponseBytes(probe.response, signal, maxBytes);
      }
      if (!isSandboxNotAwakeCode(probe.code))
        return sandboxFailure(probe, maxBytes);

      // The deliverables listing owns its 12 second timeout and cannot accept
      // the viewer signal. Check cancellation before using its result.
      const saved = await findDurableDeliverable(
        chats,
        workspacePath,
        options?.webCore ?? null,
      ).catch(() => null);
      if (signal.aborted) throw abortError();
      if (saved !== null) {
        try {
          const savedResponse = await fetchBackendUrl(
            await cloudDeliverableContentPath(
              saved.chatId,
              saved.deliverableId,
              options?.webCore ?? null,
              signal,
            ),
            { method: 'GET', signal },
          );
          if (signal.aborted) throw abortError();
          if (savedResponse.ok) {
            const savedBytes = await boundedResponseBytes(
              savedResponse,
              signal,
              maxBytes,
            );
            if (signal.aborted) throw abortError();
            if (savedBytes.status === 'ready') options?.onSavedCopy?.();
            return savedBytes;
          }
          await savedResponse.body?.cancel().catch(() => undefined);
        } catch (error) {
          if (signal.aborted || isAbort(error)) throw abortError();
        }
      }
      if (probe.code !== 'SANDBOX_NOT_READY' || probe.wakeAllowed === false) {
        return sandboxFailure(probe, maxBytes);
      }
      const woken = await fetchCloudSandboxFileResponse({
        chatId: root.chatId,
        relativePath: workspacePath,
        signal,
        wake: 'force',
      });
      if (woken.status === 'cancelled') throw abortError();
      if (woken.status === 'failed') return sandboxFailure(woken, maxBytes);
      response = woken.response;
    } else {
      const result = await fetchCloudSandboxFileResponse({
        chatId: root.chatId,
        relativePath: workspacePath,
        signal,
      });
      if (result.status === 'cancelled') throw abortError();
      if (result.status === 'failed') return sandboxFailure(result, maxBytes);
      response = result.response;
    }
  }

  return boundedResponseBytes(response, signal, maxBytes);
}
