import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { v1Route } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';

const MAX_CONCURRENT_SESSION_EXPORT_DOWNLOADS = 2;
const MAX_CONCURRENT_SESSION_EXPORT_DOWNLOADS_PER_OWNER = 1;
const SESSION_EXPORT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const SESSION_EXPORT_DOWNLOAD_TOTAL_TIMEOUT_MS = 5 * 60_000;
const SESSION_EXPORT_DOWNLOAD_CHUNK_SIZE_BYTES = 64 * 1024;
const activeDownloadCountsByOwner = new Map<number, number>();
let activeDownloadCount = 0;

function jsonError(status: number, error: string) {
  return Response.json({ error }, { status });
}

function acquireDownloadSlot(ownerUserId: number): (() => void) | null {
  const ownerDownloadCount = activeDownloadCountsByOwner.get(ownerUserId) ?? 0;

  if (
    activeDownloadCount >= MAX_CONCURRENT_SESSION_EXPORT_DOWNLOADS ||
    ownerDownloadCount >= MAX_CONCURRENT_SESSION_EXPORT_DOWNLOADS_PER_OWNER
  ) {
    return null;
  }

  activeDownloadCount += 1;
  activeDownloadCountsByOwner.set(ownerUserId, ownerDownloadCount + 1);
  let released = false;

  return () => {
    if (released) {
      return;
    }

    released = true;
    activeDownloadCount -= 1;

    const remainingOwnerDownloads =
      (activeDownloadCountsByOwner.get(ownerUserId) ?? 1) - 1;

    if (remainingOwnerDownloads === 0) {
      activeDownloadCountsByOwner.delete(ownerUserId);
    } else {
      activeDownloadCountsByOwner.set(ownerUserId, remainingOwnerDownloads);
    }
  };
}

function createBundleStream(
  bundle: Uint8Array,
  requestSignal: AbortSignal,
  releaseDownloadSlot: () => void,
): ReadableStream<Uint8Array> {
  let offset = 0;
  let idleTimeout: ReturnType<typeof setTimeout> | undefined;
  let totalTimeout: ReturnType<typeof setTimeout> | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const cleanup = () => {
    if (idleTimeout) {
      clearTimeout(idleTimeout);
      idleTimeout = undefined;
    }

    if (totalTimeout) {
      clearTimeout(totalTimeout);
      totalTimeout = undefined;
    }

    requestSignal.removeEventListener('abort', abortDownload);
    releaseDownloadSlot();
  };

  const abortDownload = () => {
    cleanup();
    streamController?.error(new Error('Session export download aborted'));
  };

  const timeOutDownload = () => {
    cleanup();
    streamController?.error(new Error('Session export download timed out'));
  };

  const armIdleTimeout = () => {
    if (idleTimeout) {
      clearTimeout(idleTimeout);
    }

    idleTimeout = setTimeout(
      timeOutDownload,
      SESSION_EXPORT_DOWNLOAD_IDLE_TIMEOUT_MS,
    );
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;

      if (requestSignal.aborted) {
        cleanup();
        controller.error(new Error('Session export download aborted'));
        return;
      }

      requestSignal.addEventListener('abort', abortDownload, { once: true });
      totalTimeout = setTimeout(
        timeOutDownload,
        SESSION_EXPORT_DOWNLOAD_TOTAL_TIMEOUT_MS,
      );
      armIdleTimeout();
    },
    pull(controller) {
      const end = Math.min(
        offset + SESSION_EXPORT_DOWNLOAD_CHUNK_SIZE_BYTES,
        bundle.byteLength,
      );

      controller.enqueue(bundle.subarray(offset, end));
      offset = end;

      if (offset === bundle.byteLength) {
        controller.close();
        cleanup();
        return;
      }

      armIdleTimeout();
    },
    cancel() {
      cleanup();
    },
  });
}

async function downloadSessionExportBundle(
  request: Request,
  { params }: { params: Promise<{ sessionExportId: string }> },
) {
  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return canopyApiRefusal(authResult);
  }

  const { sessionExportId } = await params;

  if (!isUuid(sessionExportId)) {
    return jsonError(404, 'Session export not found');
  }

  const releaseDownloadSlot = acquireDownloadSlot(authResult.user.id);

  if (!releaseDownloadSlot) {
    return Response.json(
      { error: 'Too many concurrent session export downloads' },
      { status: 429, headers: { 'Retry-After': '5' } },
    );
  }

  let sessionExport: { bundle: Uint8Array } | null;

  try {
    sessionExport = await prisma.sessionExport.findFirst({
      where: {
        externalId: sessionExportId,
        ownerUserId: authResult.user.id,
      },
      select: {
        bundle: true,
      },
    });
  } catch (error) {
    releaseDownloadSlot();
    throw error;
  }

  if (!sessionExport) {
    releaseDownloadSlot();
    return jsonError(404, 'Session export not found');
  }

  const bundle: Uint8Array = sessionExport.bundle;

  return new Response(
    createBundleStream(bundle, request.signal, releaseDownloadSlot),
    {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Length': String(bundle.byteLength),
        'Cache-Control': 'private, no-store',
      },
    },
  );
}

export const GET = v1Route(
  'canopy/session-exports/[sessionExportId]/bundle',
  downloadSessionExportBundle,
);
