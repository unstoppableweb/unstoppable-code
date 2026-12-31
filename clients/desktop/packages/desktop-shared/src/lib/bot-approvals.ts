/**
 * Bot modes S7b (CAN-10159): the "Waiting for you" rows' contract between
 * main and the desktop windows, and the two pure rules the windows apply.
 *
 * - Main is the only producer of a {@link BotApprovalRowView} (U1): the
 *   store's row without its fingerprint, context key or notices, with the
 *   stored call only as `details`.
 * - {@link mergeBotApprovalViews} applies list and answer replies in any
 *   order (U3): no row goes back to an older revision, an older list never
 *   replaces a newer one, and a failed list changes nothing.
 * - {@link readBotApprovalRefusal} finds the tool call a row sits on (U10):
 *   only a failed Canopy tool call whose output is the gate's refusal with an
 *   approval id. The id only selects a row of the chat; it never supplies
 *   text.
 *
 * Browser-safe; nothing here reads a clock.
 */
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotModeNudgeOutcomes } from '@canopy/protocol/bots/bot-mode-nudge';
import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';

/** The store's states of an approval row. */
export type BotApprovalViewState =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'claimed'
  | 'expired'
  | 'stale';

/** What the Bot's mode means for the row now, computed by main (U6). */
export type BotApprovalViewNow =
  | { readonly kind: 'bot-gone' }
  | { readonly kind: 'other-context' }
  | { readonly kind: 'wont-run'; readonly mode: BotMode }
  | { readonly kind: 'allowed-now'; readonly mode: BotMode }
  | { readonly kind: 'capped-by-org'; readonly mode: BotMode };

/** Whether Always allow is offered, and inert in the row's context (U7). */
export type BotApprovalViewAlwaysAllow =
  | { readonly offered: false }
  | { readonly offered: true; readonly orgLimitApplies: boolean };

/** One approval row as a window sees it (U1). */
export interface BotApprovalRowView {
  readonly approvalId: string;
  readonly revision: number;
  readonly state: BotApprovalViewState;
  readonly actionClass: string;
  readonly requestedMode: BotMode;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly grantExpiresAt: string | null;
  readonly answer: {
    readonly decision: 'approved' | 'declined';
    readonly alwaysAllow: boolean;
  } | null;
  /** The stored call, as JSON data: shown only in the Details block. */
  readonly details: unknown;
  readonly now: BotApprovalViewNow | null;
  readonly alwaysAllow: BotApprovalViewAlwaysAllow;
}

/** The Bot chat whose rows are read or answered. */
export interface BotApprovalChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type BotApprovalsListResponse =
  | {
      readonly kind: 'ok';
      readonly rows: readonly BotApprovalRowView[];
      /**
       * S10 (CAN-10160): the acting Bot's counted approval outcomes, for
       * the streak card; `null` when the Bot or context can't be read.
       */
      readonly nudge: BotModeNudgeOutcomes | null;
    }
  | { readonly kind: 'unavailable' };

export interface BotApprovalsAnswerRequest {
  readonly chat: BotApprovalChat;
  readonly approvalId: string;
  /** The revision the person saw. */
  readonly expectedRevision: number;
  readonly decision: 'approved' | 'declined';
  /** Approve and save a mode exception (S6d); only with `approved`. */
  readonly alwaysAllow?: boolean;
}

export type BotApprovalsAnswerResponse =
  | {
      readonly kind:
        | 'ok'
        | 'changed'
        | 'already_answered'
        | 'expired'
        | 'not_eligible';
      readonly row: BotApprovalRowView;
    }
  | { readonly kind: 'not_found' | 'unavailable' | 'outcome_unknown' };

/** Main's notice that a chat's rows may have changed; carries no row data. */
export type BotApprovalsChangedEvent = BotApprovalChat;

/** `window.api.botApprovals`: this computer's own app windows only. */
export interface BotApprovalsApi {
  list(chat: BotApprovalChat): Promise<BotApprovalsListResponse>;
  answer(
    request: BotApprovalsAnswerRequest,
  ): Promise<BotApprovalsAnswerResponse>;
  onChanged(listener: (event: BotApprovalsChangedEvent) => void): () => void;
}

/** A window's rows of one chat, as merged from replies (U3). */
export interface BotApprovalViews {
  /** Rows in the order of the newest applied list. */
  readonly rows: readonly BotApprovalRowView[];
  /** The request number of the newest applied list; 0 before any. */
  readonly listSeq: number;
}

export const NO_BOT_APPROVAL_VIEWS: BotApprovalViews = Object.freeze({
  rows: Object.freeze([]),
  listSeq: 0,
});

function newer(
  current: BotApprovalRowView | undefined,
  incoming: BotApprovalRowView,
): BotApprovalRowView {
  // An equal revision takes the later read: its now-note may be newer.
  return current !== undefined && current.revision > incoming.revision
    ? current
    : incoming;
}

/**
 * U3, the one place replies are applied. `list` is a successful list reply
 * with its request number: an older one than the last applied is dropped,
 * and a newer one decides which rows exist. `row` is one row from an answer
 * reply: it replaces a lower revision but never re-adds a row the newest
 * list dropped. A failed list is never passed here, so it changes nothing.
 */
export function mergeBotApprovalViews(
  current: BotApprovalViews,
  incoming:
    | {
        readonly kind: 'list';
        readonly seq: number;
        readonly rows: readonly BotApprovalRowView[];
      }
    | { readonly kind: 'row'; readonly row: BotApprovalRowView },
): BotApprovalViews {
  const byId = new Map(current.rows.map((row) => [row.approvalId, row]));
  if (incoming.kind === 'row') {
    const known = byId.get(incoming.row.approvalId);
    if (known === undefined) return current;
    const kept = newer(known, incoming.row);
    if (kept === known) return current;
    return {
      listSeq: current.listSeq,
      rows: current.rows.map((row) =>
        row.approvalId === kept.approvalId ? kept : row,
      ),
    };
  }
  if (incoming.seq <= current.listSeq) return current;
  return {
    listSeq: incoming.seq,
    rows: incoming.rows.map((row) => newer(byId.get(row.approvalId), row)),
  };
}

const APPROVAL_ID =
  /^bot_approval_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANCHOR_REASONS: ReadonlySet<unknown> = new Set([
  'awaiting_approval',
  'approved_use_run',
  'declined',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The approval id in a failed tool result whose whole output is the gate's
 * refusal (`bot_mode_refused` with a held reason and a store-shaped id), or
 * null. Says nothing about which tool answered: see
 * {@link readBotApprovalRefusal}.
 */
export function readBotApprovalRefusalOutput(
  result: { readonly output: string; readonly isError: boolean } | undefined,
): string | null {
  if (result?.isError !== true || !result.output.trimStart().startsWith('{'))
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== false || !isRecord(parsed.error))
    return null;
  const { code, reason, approvalId } = parsed.error;
  return code === 'bot_mode_refused' &&
    ANCHOR_REASONS.has(reason) &&
    typeof approvalId === 'string' &&
    APPROVAL_ID.test(approvalId)
    ? approvalId
    : null;
}

/**
 * U10: the approval id a tool call's row sits on, or null. Only a failed
 * call of one of Canopy's own tools counts, and only when its output is the
 * gate's refusal; a shell or another server's output that prints the same
 * text never anchors a row.
 */
export function readBotApprovalRefusal(
  toolName: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
): string | null {
  return getCanonicalAppAdvisorToolKey(toolName) === null
    ? null
    : readBotApprovalRefusalOutput(result);
}
