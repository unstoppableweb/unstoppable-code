import {
  BOT_APPROVAL_LIMITS,
  BOT_MODE_EXCEPTION_LIMIT,
  botApprovalCallBytes,
  botModeExceptionKey,
  isBotModeExceptable,
  type BotApprovalRequest,
  type BotApprovalRow,
  type BotModeException,
} from '@canopy/protocol/canopy-core';

/**
 * Bot mode approvals (CAN-10157 S6a): a call the Bot-mode gate held for the
 * person's answer, and the one-shot grant an Approve makes of it. Pure
 * transitions over the rows `approval-store.ts` read and validated, run by
 * it under the file lock.
 */
const PENDING_TTL_MS = BOT_APPROVAL_LIMITS.ttlMs;
const GRANT_TTL_MS = BOT_APPROVAL_LIMITS.ttlMs;
/** A Decline is repeated, and a claimed row kept for its replay, this long. */
const RECENT_MS = BOT_APPROVAL_LIMITS.ttlMs;
/**
 * CAN-10415: how long a native grant's tool use is admitted again by the
 * same id, so every check of that one call (a hook, `canUseTool`, the check
 * after a card, which may stay open for hours) agrees.
 */
const NATIVE_RECHECK_MS = RECENT_MS;
const CLOSED_RETENTION_MS = BOT_APPROVAL_LIMITS.closedRetentionMs;
const MAX_CLOSED = BOT_APPROVAL_LIMITS.closedKept;

const at = (now: Date, plusMs = 0): string =>
  new Date(now.getTime() + plusMs).toISOString();
const before = (iso: string | null, now: Date): boolean =>
  iso !== null && Date.parse(iso) <= now.getTime();
/** Whether `iso` is less than `windowMs` before `now`. */
const within = (iso: string, windowMs: number, now: Date): boolean =>
  Date.parse(iso) + windowMs > now.getTime();
const sameChat = (
  row: BotApprovalRow,
  request: Pick<BotApprovalRequest, 'botId' | 'chat'>,
): boolean =>
  row.botId === request.botId &&
  row.chat.projectId === request.chat.projectId &&
  row.chat.worktreeId === request.chat.worktreeId &&
  row.chat.chatId === request.chat.chatId;
const isOpen = (row: BotApprovalRow): boolean =>
  row.state === 'pending' || row.state === 'approved';

/**
 * Expires lapsed pending rows and grants, then drops closed rows: all of
 * them after 7 days, and past the newest 200 by closing time, except rows
 * closed in the last 24 h (a Decline is still repeated, a claim can still
 * replay) and rows whose notice is not delivered yet. Deterministic from
 * the rows and `now`, so an expiry reads the same until a write stores it.
 */
export function normalizeApprovals(
  rows: readonly BotApprovalRow[],
  now: Date,
): BotApprovalRow[] {
  const swept = rows.map((row): BotApprovalRow => {
    const lapsedAt =
      row.state === 'pending'
        ? row.expiresAt
        : row.state === 'approved'
          ? row.grantExpiresAt
          : null;
    return lapsedAt !== null && before(lapsedAt, now)
      ? {
          ...row,
          state: 'expired',
          revision: row.revision + 1,
          closedAt: lapsedAt,
        }
      : row;
  });
  const closedAt = (row: BotApprovalRow): string =>
    row.closedAt ?? row.createdAt;
  const recent = (row: BotApprovalRow): boolean =>
    within(closedAt(row), CLOSED_RETENTION_MS, now);
  const exempt = (row: BotApprovalRow): boolean =>
    within(closedAt(row), RECENT_MS, now) ||
    row.notices.some((notice) => notice.deliveredAt === null);
  const kept = new Set(
    swept
      .filter((row) => !isOpen(row) && recent(row) && !exempt(row))
      .sort((a, b) => Date.parse(closedAt(a)) - Date.parse(closedAt(b)))
      .slice(-MAX_CLOSED)
      .map((row) => row.approvalId),
  );
  return swept.filter(
    (row) =>
      isOpen(row) || (recent(row) && (exempt(row) || kept.has(row.approvalId))),
  );
}

export type BotApprovalResolution =
  | { kind: 'claimed'; approvalId: string }
  | { kind: 'approved'; approvalId: string }
  | { kind: 'awaiting'; approvalId: string; created: boolean }
  | { kind: 'declined'; approvalId: string }
  | { kind: 'cannot_queue'; reason: 'too_large' | 'quota' | 'no_tool_use_id' };

/**
 * The gate's one write per `needs_approval` decision (D0 §4). A native call
 * claims a live grant for the identical call in the same chat and context,
 * and the tool use that claimed it is admitted again for a short while
 * (CAN-10415 R3); an app action is told to run its grant; otherwise the same
 * open request is reused, a recent Decline is repeated, or a new pending row
 * is created.
 */
export function resolveApproval(
  rows: readonly BotApprovalRow[],
  request: BotApprovalRequest,
  options: { now: Date; newId: () => string; toolUseId: string | null },
): { rows: BotApprovalRow[]; result: BotApprovalResolution } {
  const { now } = options;
  let next = [...rows];
  const sameCall = (row: BotApprovalRow): boolean =>
    sameChat(row, request) &&
    row.surface === request.surface &&
    row.fingerprint === request.fingerprint;
  const match = (state: BotApprovalRow['state']): BotApprovalRow | undefined =>
    next.find(
      (row) =>
        sameCall(row) &&
        row.contextKey === request.contextKey &&
        row.state === state,
    );
  if (request.surface === 'native') {
    const toolUseId = options.toolUseId;
    if (toolUseId === null || toolUseId === '')
      return {
        rows: next,
        result: { kind: 'cannot_queue', reason: 'no_tool_use_id' },
      };
    // By id and tool, not fingerprint: between one call's checks only
    // Canopy's own hooks change its input (a rewritten Bash command); the
    // model can't.
    const own = next.find(
      (row) =>
        sameChat(row, request) &&
        row.surface === 'native' &&
        row.toolKey === request.toolKey &&
        row.contextKey === request.contextKey &&
        row.state === 'claimed' &&
        row.claimedBy?.toolUseId === toolUseId &&
        within(row.claimedBy.at, NATIVE_RECHECK_MS, now),
    );
    if (own)
      return {
        rows: next,
        result: { kind: 'claimed', approvalId: own.approvalId },
      };
    // A grant asked for in another context never carries over (R4).
    next = next.map((row) =>
      sameCall(row) &&
      row.state === 'approved' &&
      row.contextKey !== request.contextKey
        ? {
            ...row,
            state: 'stale',
            revision: row.revision + 1,
            closedAt: at(now),
          }
        : row,
    );
    const grant = match('approved');
    if (grant) {
      const claimed = claimRow(grant, toolUseId, now);
      return {
        rows: next.map((row) =>
          row.approvalId === grant.approvalId ? claimed : row,
        ),
        result: { kind: 'claimed', approvalId: grant.approvalId },
      };
    }
  } else {
    const grant = match('approved');
    if (grant)
      return {
        rows: next,
        result: { kind: 'approved', approvalId: grant.approvalId },
      };
  }
  const pending = match('pending');
  if (pending)
    return {
      rows: next,
      result: {
        kind: 'awaiting',
        approvalId: pending.approvalId,
        created: false,
      },
    };
  const declined = next.find(
    (row) =>
      sameCall(row) &&
      row.contextKey === request.contextKey &&
      row.state === 'declined' &&
      row.answer !== null &&
      within(row.answer.at, RECENT_MS, now),
  );
  if (declined)
    return {
      rows: next,
      result: { kind: 'declined', approvalId: declined.approvalId },
    };
  if (botApprovalCallBytes(request.call) > BOT_APPROVAL_LIMITS.callBytes)
    return {
      rows: next,
      result: { kind: 'cannot_queue', reason: 'too_large' },
    };
  const open = next.filter(isOpen);
  if (
    open.length >= BOT_APPROVAL_LIMITS.open ||
    open.filter((row) => sameChat(row, request)).length >=
      BOT_APPROVAL_LIMITS.openPerChat
  )
    return { rows: next, result: { kind: 'cannot_queue', reason: 'quota' } };
  const row: BotApprovalRow = {
    ...request,
    approvalId: options.newId(),
    revision: 1,
    state: 'pending',
    createdAt: at(now),
    expiresAt: at(now, PENDING_TTL_MS),
    answer: null,
    grantExpiresAt: null,
    claimedBy: null,
    closedAt: null,
    notices: [],
  };
  return {
    rows: [...next, row],
    result: { kind: 'awaiting', approvalId: row.approvalId, created: true },
  };
}

function claimRow(
  row: BotApprovalRow,
  toolUseId: string,
  now: Date,
): BotApprovalRow {
  return {
    ...row,
    state: 'claimed',
    revision: row.revision + 1,
    claimedBy: { toolUseId, at: at(now) },
    closedAt: at(now),
  };
}

export type BotApprovalClaim =
  | { kind: 'claimed'; row: BotApprovalRow; replay: boolean }
  | {
      kind: 'refused';
      reason:
        | 'not_found'
        | 'context_changed'
        | 'not_approved'
        | 'already_used'
        | 'no_tool_use_id';
    };

/**
 * Claims an app-action grant for one tool call (R5): only a live approved
 * row in the same chat and context. The same `toolUseId` claims again only
 * when `replayable` (the action-runs ledger records the action, so the
 * re-delivered call joins its replay); any other second claim is refused.
 */
export function claimApproval(
  rows: readonly BotApprovalRow[],
  request: {
    approvalId: string;
    botId: string;
    chat: BotApprovalRequest['chat'];
    contextKey: string;
    toolUseId: string | null;
    replayable: boolean;
  },
  now: Date,
): { rows: BotApprovalRow[]; result: BotApprovalClaim } {
  const next = [...rows];
  const refuse = (
    reason: Extract<BotApprovalClaim, { kind: 'refused' }>['reason'],
  ): { rows: BotApprovalRow[]; result: BotApprovalClaim } => ({
    rows: next,
    result: { kind: 'refused', reason },
  });
  if (request.toolUseId === null || request.toolUseId === '')
    return refuse('no_tool_use_id');
  const row = next.find(
    (candidate) =>
      candidate.approvalId === request.approvalId &&
      candidate.surface === 'app-action' &&
      sameChat(candidate, request),
  );
  if (!row) return refuse('not_found');
  if (row.contextKey !== request.contextKey) return refuse('context_changed');
  if (row.state === 'claimed')
    return request.replayable && row.claimedBy?.toolUseId === request.toolUseId
      ? { rows: next, result: { kind: 'claimed', row, replay: true } }
      : refuse('already_used');
  if (row.state !== 'approved') return refuse('not_approved');
  const claimed = claimRow(row, request.toolUseId, now);
  return {
    rows: next.map((candidate) => (candidate === row ? claimed : candidate)),
    result: { kind: 'claimed', row: claimed, replay: false },
  };
}

export type BotApprovalAnswer =
  | { kind: 'ok'; row: BotApprovalRow; notice: string | null }
  | {
      kind: 'changed' | 'already_answered' | 'expired' | 'not_eligible';
      row: BotApprovalRow;
    }
  | { kind: 'not_found' };

/**
 * The person's answer (R6): only `pending` moves, only at the revision they
 * saw. The notice for the Bot is added in the same write (R8); repeating the
 * same answer is `ok` with no new notice, so a lost reply can be retried.
 * Always allow (S6d) is an Approve the store also turns into a mode
 * exception; it is `not_eligible` for a row R9 excludes, and an answer that
 * differs from the stored one only in Always allow is `already_answered`.
 */
export function answerApproval(
  rows: readonly BotApprovalRow[],
  request: {
    approvalId: string;
    expectedRevision: number;
    decision: 'approved' | 'declined';
    alwaysAllow?: boolean;
  },
  now: Date,
): { rows: BotApprovalRow[]; result: BotApprovalAnswer } {
  const next = [...rows];
  const row = next.find(
    (candidate) => candidate.approvalId === request.approvalId,
  );
  if (!row) return { rows: next, result: { kind: 'not_found' } };
  const alwaysAllow = request.alwaysAllow === true;
  if (
    alwaysAllow &&
    (request.decision !== 'approved' ||
      !isBotModeExceptable(row.actionClass, row.actionKey))
  )
    return { rows: next, result: { kind: 'not_eligible', row } };
  if (row.state !== 'pending') {
    const kind =
      row.answer === null
        ? 'expired'
        : row.answer.decision === request.decision &&
            row.answer.alwaysAllow === alwaysAllow
          ? 'ok'
          : 'already_answered';
    return {
      rows: next,
      result: kind === 'ok' ? { kind, row, notice: null } : { kind, row },
    };
  }
  if (row.revision !== request.expectedRevision)
    return { rows: next, result: { kind: 'changed', row } };
  const noticeId = `bot-approval:${row.approvalId}:${request.decision}`;
  const answered: BotApprovalRow = {
    ...row,
    state: request.decision,
    revision: row.revision + 1,
    answer: { decision: request.decision, alwaysAllow, at: at(now) },
    grantExpiresAt:
      request.decision === 'approved' ? at(now, GRANT_TTL_MS) : null,
    closedAt: request.decision === 'declined' ? at(now) : null,
    notices: [...row.notices, { noticeId, deliveredAt: null }],
  };
  return {
    rows: next.map((candidate) => (candidate === row ? answered : candidate)),
    result: { kind: 'ok', row: answered, notice: noticeId },
  };
}

/**
 * The exception an Always allow answer makes (S6d), built from the row
 * alone: its Bot, action key, class and context. Adding one that exists
 * changes nothing, so a retried answer repairs a lost write. Returns null
 * when the row is not an Always allow Approve or the list is full.
 */
export function addBotModeException(
  exceptions: readonly BotModeException[],
  row: BotApprovalRow,
  now: Date,
): BotModeException[] | null {
  if (
    row.answer?.decision !== 'approved' ||
    !row.answer.alwaysAllow ||
    !isBotModeExceptable(row.actionClass, row.actionKey)
  )
    return null;
  const exception: BotModeException = {
    botId: row.botId,
    actionKey: row.actionKey,
    actionClass: row.actionClass,
    scope: row.context,
    approvalId: row.approvalId,
    createdAt: at(now),
  };
  const key = botModeExceptionKey(exception);
  if (exceptions.some((existing) => botModeExceptionKey(existing) === key))
    return [...exceptions];
  if (exceptions.length >= BOT_MODE_EXCEPTION_LIMIT) return null;
  return [...exceptions, exception];
}

/** Marks notices delivered; unknown ids change nothing. */
export function markApprovalNoticesDelivered(
  rows: readonly BotApprovalRow[],
  noticeIds: readonly string[],
  now: Date,
): BotApprovalRow[] {
  const ids = new Set(noticeIds);
  return rows.map((row) =>
    row.notices.some(
      (notice) => ids.has(notice.noticeId) && notice.deliveredAt === null,
    )
      ? {
          ...row,
          notices: row.notices.map((notice) =>
            ids.has(notice.noticeId) && notice.deliveredAt === null
              ? { ...notice, deliveredAt: at(now) }
              : notice,
          ),
        }
      : row,
  );
}
