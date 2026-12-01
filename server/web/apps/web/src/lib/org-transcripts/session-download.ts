import {
  ORG_TRANSCRIPT_SESSION_DOWNLOAD_BYTE_LIMIT,
  type OrgTranscriptDownloadFormat,
} from '@canopy/protocol/canopy-core';
import type { TelemetryEnv } from '@/lib/telemetry/secret-encryption';
import { recordOrgTranscriptAccess } from './access-log';
import type { OrgTranscriptAccess } from './authz';
import { sessionDownloadSlots } from './download-slots';
import { OrgTranscriptError } from './errors';
import { safeDownloadFilename } from './path-safety';
import {
  projectSessionTurns,
  resolveOrgTranscriptSession,
  selectSessionTurnRows,
  toTranscriptTurn,
} from './session-read';
import {
  renderSessionMarkdownHeader,
  renderTurnsJsonl,
  renderTurnsMarkdown,
} from './session-render';

const PAGE_TURNS = 25;

export interface RenderedSessionDownload {
  body: string;
  filename: string;
  contentType: string;
}

export const SESSION_DOWNLOAD_CONTENT_TYPES: Record<
  OrgTranscriptDownloadFormat,
  string
> = {
  md: 'text/markdown; charset=utf-8',
  jsonl: 'application/x-ndjson',
};

/**
 * Renders a whole session for download. Sessions over 50 MiB (by the size
 * estimate) are refused with `too_large` ("Use Export"). The file is rendered
 * fully and `SESSION_DOWNLOADED` recorded before the caller sends a byte, so a
 * storage error is a clean refusal and never a partial file.
 */
export async function renderOrgTranscriptSessionDownload(
  access: OrgTranscriptAccess,
  sessionId: string,
  format: OrgTranscriptDownloadFormat,
  env?: TelemetryEnv,
  now: Date = new Date(),
): Promise<RenderedSessionDownload> {
  const session = await resolveOrgTranscriptSession(access, sessionId, now);
  if (session.bodyBytes > ORG_TRANSCRIPT_SESSION_DOWNLOAD_BYTE_LIMIT) {
    throw new OrgTranscriptError(
      'too_large',
      'Session is too large to download',
    );
  }
  const release = sessionDownloadSlots.acquire('session');
  try {
    const chunks: string[] =
      format === 'md' ? [renderSessionMarkdownHeader(session.summary)] : [];
    const cache = new Map<string, Promise<Map<string, string>>>();
    let after: { startedAt: Date; id: number } | undefined;
    for (;;) {
      const rows = await selectSessionTurnRows(access.orgId, session.key, {
        ...(after === undefined ? {} : { after }),
        take: PAGE_TURNS,
        asOf: now,
      });
      if (rows.length === 0) break;
      const projected = await projectSessionTurns(rows, {
        ...(env === undefined ? {} : { env }),
        archiveCache: cache,
      });
      const turns = projected.map(toTranscriptTurn);
      chunks.push(
        format === 'md' ? renderTurnsMarkdown(turns) : renderTurnsJsonl(turns),
      );
      const last = rows.at(-1);
      if (last === undefined || rows.length < PAGE_TURNS) break;
      after = { startedAt: last.startedAt, id: last.id };
    }
    await recordOrgTranscriptAccess(access, {
      eventType: 'SESSION_DOWNLOADED',
      subjectUserId: session.memberUserId,
      sessionRef: session.summary.id,
      sessionBranchName: session.summary.branchName,
      format,
    });
    return {
      body: chunks.join(''),
      filename: safeDownloadFilename(
        `${session.summary.branchName}-${session.summary.lastActivityAt.slice(0, 10)}`,
        session.summary.id,
        format === 'md' ? '.md' : '.jsonl',
      ),
      contentType: SESSION_DOWNLOAD_CONTENT_TYPES[format],
    };
  } finally {
    release();
  }
}
