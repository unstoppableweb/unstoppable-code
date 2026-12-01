import { z } from 'zod';
import type {
  OrgTranscriptMessage,
  OrgTranscriptSessionGetResult,
  OrgTranscriptTurn,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { TelemetryEnv } from '@/lib/telemetry/secret-encryption';
import type { TranscriptArchiveReadCache } from '@/lib/telemetry/transcript-body-store';
import {
  projectTranscriptTurns,
  type ProjectedTranscriptTurn,
} from '@/lib/telemetry/transcript-projection';
import { isUuid } from '@/lib/uuid';
import { recordOrgTranscriptAccess } from './access-log';
import type { OrgTranscriptAccess } from './authz';
import { OrgTranscriptError } from './errors';
import { querySessionsByKey, type SessionRow } from './session-query';
import { qualifyingTurnWhere, type SessionKey } from './session-selection';

const logger = loggerFor('org-transcripts');

/** Session view page: up to 25 turns or 2 MiB of projected messages, at least one turn. */
export const SESSION_VIEW_TURN_LIMIT = 25;
export const SESSION_VIEW_BYTE_BUDGET = 2 * 1024 * 1024;

const TURN_SELECT = {
  id: true,
  externalId: true,
  encryptedBody: true,
  bodyArchiveKey: true,
  keyVersion: true,
  provider: true,
  status: true,
  model: true,
  startedAt: true,
  completedAt: true,
  bodyPlaintextBytes: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
} as const;

/**
 * Resolves a session ID (any qualifying turn's external ID) inside the
 * organization's current scope. Another org's ID, a turn that left the scope
 * and an unknown ID all answer not found.
 */
export async function resolveOrgTranscriptSession(
  access: OrgTranscriptAccess,
  sessionId: string,
  asOf: Date = new Date(),
): Promise<SessionRow> {
  if (!isUuid(sessionId)) {
    throw new OrgTranscriptError('not_found', 'Session not found');
  }
  const turn = await prisma.transcriptTurn.findFirst({
    where: { externalId: sessionId, ...qualifyingTurnWhere(access.orgId) },
    select: { worktreeId: true, clientChatId: true },
  });
  if (turn === null || turn.clientChatId === null) {
    throw new OrgTranscriptError('not_found', 'Session not found');
  }
  const key = { worktreeId: turn.worktreeId, clientChatId: turn.clientChatId };
  const rows = await querySessionsByKey(access.orgId, [key], asOf);
  const row = rows.values().next().value;
  if (row === undefined) {
    throw new OrgTranscriptError('not_found', 'Session not found');
  }
  return row;
}

interface TurnPosition {
  startedAt: Date;
  id: number;
}

export type SessionTurnRow = Awaited<
  ReturnType<typeof selectSessionTurnRows>
>[number];

/** One page of a session's qualifying turns, ordered by `(startedAt, id)`. */
export async function selectSessionTurnRows(
  orgId: number,
  key: SessionKey,
  options: { after?: TurnPosition; take: number; asOf?: Date },
) {
  const after = options.after;
  return prisma.transcriptTurn.findMany({
    where: {
      AND: [
        qualifyingTurnWhere(orgId),
        { worktreeId: key.worktreeId, clientChatId: key.clientChatId },
        ...(options.asOf === undefined
          ? []
          : [{ completedAt: { lte: options.asOf } }]),
        ...(after === undefined
          ? []
          : [
              {
                OR: [
                  { startedAt: { gt: after.startedAt } },
                  { startedAt: after.startedAt, id: { gt: after.id } },
                ],
              },
            ]),
      ],
    },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    take: options.take,
    select: TURN_SELECT,
  });
}

/**
 * Projects turns, separating permanent per-turn failures (`unavailable`) from
 * a storage error after retries, which becomes a retryable refusal.
 */
export async function projectSessionTurns(
  turns: readonly SessionTurnRow[],
  options: { env?: TelemetryEnv; archiveCache?: TranscriptArchiveReadCache },
): Promise<ProjectedTranscriptTurn<SessionTurnRow>[]> {
  try {
    return await projectTranscriptTurns(turns, {
      // Messages carry the turn's own ID, as the memory explorer's do.
      chatId: (turn) => turn.externalId,
      onUnavailable: 'report',
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.archiveCache === undefined
        ? {}
        : { archiveCache: options.archiveCache }),
      log: {
        logger,
        decryptFailed: 'Failed to decrypt organization transcript turn',
        projectFailed: 'Failed to project organization transcript turn',
      },
    });
  } catch (error) {
    logger.warn('Organization transcript storage read failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    throw new OrgTranscriptError(
      'storage_unavailable',
      'Stored transcripts are unavailable',
    );
  }
}

export function toTranscriptMessage(
  message: RemoteControlChatMessage,
): OrgTranscriptMessage {
  return {
    scope: 'worktree',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    ...(message.parts === undefined ? {} : { parts: message.parts }),
  };
}

export function toTranscriptTurn(
  projected: ProjectedTranscriptTurn<SessionTurnRow>,
): OrgTranscriptTurn {
  const { turn } = projected;
  return {
    id: turn.externalId,
    startedAt: turn.startedAt.toISOString(),
    completedAt: turn.completedAt?.toISOString() ?? null,
    model: turn.model,
    messages: projected.messages.map(toTranscriptMessage),
    ...(projected.unavailable === undefined
      ? {}
      : { unavailable: projected.unavailable }),
  };
}

const turnsCursorSchema = z.strictObject({
  v: z.literal(1),
  asOf: z.iso.datetime(),
  startedAt: z.iso.datetime(),
  id: z.number().int().positive(),
});

function encodeTurnsCursor(asOf: Date, position: TurnPosition): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      asOf: asOf.toISOString(),
      startedAt: position.startedAt.toISOString(),
      id: position.id,
    }),
  ).toString('base64url');
}

function decodeTurnsCursor(raw: string): { asOf: Date; after: TurnPosition } {
  try {
    const parsed = turnsCursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    if (parsed.success) {
      return {
        asOf: new Date(parsed.data.asOf),
        after: {
          startedAt: new Date(parsed.data.startedAt),
          id: parsed.data.id,
        },
      };
    }
  } catch {
    // Fall through to the typed refusal.
  }
  throw new OrgTranscriptError('invalid', 'Invalid cursor');
}

/**
 * Clock tolerance between the cursor's `asOf` (this server's clock) and the
 * view event's `createdAt` (the database's).
 */
const VIEW_CLOCK_TOLERANCE_MS = 60_000;

/**
 * Whether this viewer has a `SESSION_VIEWED` for the session recorded when the
 * cursor's snapshot began. A cursor is client-held and unsigned, so a page
 * past the first records nothing only when a recorded first view backs it.
 */
async function hasRecordedView(
  access: OrgTranscriptAccess,
  sessionRef: string,
  asOf: Date,
): Promise<boolean> {
  const event = await prisma.organizationTranscriptAccessEvent.findFirst({
    where: {
      organizationId: access.orgId,
      actorUserId: access.userId,
      eventType: 'SESSION_VIEWED',
      sessionRef,
      createdAt: { gte: new Date(asOf.getTime() - VIEW_CLOCK_TOLERANCE_MS) },
    },
    select: { id: true },
  });
  return event !== null;
}

/**
 * One page of a session's transcript. The first page records
 * `SESSION_VIEWED` before returning; a later page records nothing when that
 * view is on record, and records it otherwise (a hand-built cursor).
 */
export async function getOrgTranscriptSession(
  access: OrgTranscriptAccess,
  sessionId: string,
  turnsCursor?: string,
  env?: TelemetryEnv,
  now: Date = new Date(),
): Promise<OrgTranscriptSessionGetResult> {
  const position =
    turnsCursor === undefined ? null : decodeTurnsCursor(turnsCursor);
  const asOf = position?.asOf ?? now;
  const session = await resolveOrgTranscriptSession(access, sessionId, asOf);
  const rows = await selectSessionTurnRows(access.orgId, session.key, {
    ...(position === null ? {} : { after: position.after }),
    take: SESSION_VIEW_TURN_LIMIT + 1,
    asOf,
  });
  const candidates = rows.slice(0, SESSION_VIEW_TURN_LIMIT);
  const projected = await projectSessionTurns(candidates, {
    ...(env === undefined ? {} : { env }),
    archiveCache: new Map(),
  });

  const turns: OrgTranscriptTurn[] = [];
  let bytes = 0;
  for (const entry of projected) {
    const turn = toTranscriptTurn(entry);
    const size = Buffer.byteLength(JSON.stringify(turn.messages));
    if (turns.length > 0 && bytes + size > SESSION_VIEW_BYTE_BUDGET) break;
    turns.push(turn);
    bytes += size;
  }
  const lastIncluded = projected[turns.length - 1]?.turn;
  const hasMore = turns.length < rows.length;

  if (
    position === null ||
    !(await hasRecordedView(access, session.summary.id, position.asOf))
  ) {
    await recordOrgTranscriptAccess(access, {
      eventType: 'SESSION_VIEWED',
      subjectUserId: session.memberUserId,
      sessionRef: session.summary.id,
      sessionBranchName: session.summary.branchName,
    });
  }

  return {
    session: session.summary,
    turns,
    nextTurnsCursor:
      hasMore && lastIncluded !== undefined
        ? encodeTurnsCursor(asOf, {
            startedAt: lastIncluded.startedAt,
            id: lastIncluded.id,
          })
        : null,
  };
}
