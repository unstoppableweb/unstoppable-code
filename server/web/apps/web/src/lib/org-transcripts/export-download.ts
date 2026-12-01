import { pipeline, type Readable } from 'node:stream';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { createTranscriptExportReadStream } from '@/lib/telemetry/transcript-export-storage';
import { isUuid } from '@/lib/uuid';
import { recordOrgTranscriptAccess } from './access-log';
import type { OrgTranscriptAccess } from './authz';
import { exportDownloadSlots } from './download-slots';
import { OrgTranscriptError } from './errors';
import { ExportSegmentDecryptor, unwrapExportDataKey } from './export-crypto';
import { safeDownloadFilename } from './path-safety';

const logger = loggerFor('org-transcripts-export-download');

export interface OpenedExportDownload {
  /** Decrypted ZIP bytes; destroy it on client abort. */
  stream: Readable;
  sizeBytes: number;
  filename: string;
  /** Releases the download slot and destroys the storage read. Idempotent. */
  close: () => void;
}

/**
 * Opens a Ready export for streaming, in order: look it up inside the org,
 * require Ready and unexpired (`gone` otherwise), take a per-org slot
 * (`busy`), record `EXPORT_DOWNLOADED`, then open and decrypt the object. A
 * storage error before the first byte is `storage_unavailable`; a failed tag
 * mid-stream errors the stream, so the client sees a short body.
 */
export async function openOrgTranscriptExportDownload(
  access: OrgTranscriptAccess,
  exportId: string,
  now: Date = new Date(),
): Promise<OpenedExportDownload> {
  if (!isUuid(exportId)) {
    throw new OrgTranscriptError('not_found', 'Export not found');
  }
  const row = await prisma.organizationTranscriptExport.findFirst({
    where: { externalId: exportId, organizationId: access.orgId },
    select: {
      id: true,
      externalId: true,
      status: true,
      createdAt: true,
      expiresAt: true,
      objectKey: true,
      wrappedDataKey: true,
      keyVersion: true,
      sizeBytes: true,
    },
  });
  if (row === null) {
    throw new OrgTranscriptError('not_found', 'Export not found');
  }
  if (
    row.status !== 'READY' ||
    row.expiresAt === null ||
    row.expiresAt <= now ||
    row.objectKey === null ||
    row.wrappedDataKey === null ||
    row.keyVersion === null ||
    row.sizeBytes === null
  ) {
    if (row.status === 'QUEUED' || row.status === 'RUNNING') {
      throw new OrgTranscriptError('not_found', 'Export is not ready');
    }
    throw new OrgTranscriptError('gone', 'Export is no longer available');
  }

  const release = exportDownloadSlots.acquire(access.orgExternalId);
  let source: Readable | null = null;
  const close = () => {
    release();
    source?.destroy();
  };
  try {
    const dataKey = unwrapExportDataKey(
      row.externalId,
      row.wrappedDataKey,
      row.keyVersion,
    );
    await recordOrgTranscriptAccess(access, {
      eventType: 'EXPORT_DOWNLOADED',
      exportId: row.id,
    });
    try {
      source = await createTranscriptExportReadStream(row.objectKey);
    } catch (error) {
      logger.warn('Export object read failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      throw new OrgTranscriptError(
        'storage_unavailable',
        'Export storage is unavailable',
      );
    }
    const decryptor = new ExportSegmentDecryptor(dataKey, row.externalId);
    // The slot is held until the client has read the last byte (the
    // decryptor closes after its readable side ends or is destroyed), not
    // just until the storage read has been decrypted.
    decryptor.once('close', close);
    pipeline(source, decryptor, (error) => {
      if (error) {
        logger.warn('Export download stream failed', {
          errorName: error.name,
        });
        close();
      }
    });
    return {
      stream: decryptor,
      sizeBytes: Number(row.sizeBytes),
      filename: safeDownloadFilename(
        `transcripts-${row.createdAt.toISOString().slice(0, 10)}`,
        'transcripts',
        '.zip',
      ),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
