/**
 * Bot modes S7 (CAN-10159, design note U4/U5/U7/U8): the words and buttons of
 * a "Waiting for you" row. Pure: every word comes from the closed tables
 * below, the class phrase table and the mode labels. The stored call reaches
 * the screen only as the Details text, never inside a sentence. The store
 * decides the state; nothing here compares clocks except the "5m ago" label.
 */
import { botApprovalClassPhrase } from '@canopy/protocol/bots/bot-approval-phrases';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotApprovalRow } from '@canopy/protocol/canopy-core';
import type {
  BotApprovalLineButton,
  BotApprovalLineContent,
} from '@canopy/ui-shared/components/bots';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { botModeLabel } from '../bot-mode/bot-mode-copy';

/** The store's states of an approval row (`BotApprovalRow.state`). */
export type BotApprovalLineState = BotApprovalRow['state'];

/**
 * What the Bot's mode means for the row now, computed by the host when it
 * lists the rows (at most one, the first that applies).
 */
export type BotApprovalLineNow =
  | { readonly kind: 'bot-gone' }
  | { readonly kind: 'other-context' }
  | { readonly kind: 'wont-run'; readonly mode: BotMode }
  | { readonly kind: 'allowed-now'; readonly mode: BotMode }
  | { readonly kind: 'capped-by-org'; readonly mode: BotMode };

/**
 * Whether Always allow is offered for the row, and if offered, whether the
 * organization's limit makes it inert in the row's workspace context.
 */
export type BotApprovalLineAlwaysAllow =
  | { readonly offered: false }
  | { readonly offered: true; readonly orgLimitApplies: boolean };

/** The row as the host's view gives it; the model reads only these fields. */
export interface BotApprovalLineView {
  readonly state: BotApprovalLineState;
  readonly actionClass: string;
  readonly requestedMode: BotMode;
  readonly createdAt: string;
  readonly answer: {
    readonly decision: 'approved' | 'declined';
    readonly alwaysAllow: boolean;
  } | null;
  /** The stored call, as JSON data. */
  readonly details: unknown;
  readonly now: BotApprovalLineNow | null;
  readonly alwaysAllow: BotApprovalLineAlwaysAllow;
}

export type BotApprovalLineChoice = 'approve' | 'always-allow' | 'decline';

/**
 * An answer problem the window holds for the row. `checking`: the reply was
 * lost and the rows are being read again. `try-again`: still waiting after
 * that read. `unavailable`: approvals couldn't be read or answered.
 * `expired-before-answer`: the store expired the row before the answer.
 */
export type BotApprovalLineProblem =
  | 'checking'
  | 'try-again'
  | 'unavailable'
  | 'expired-before-answer';

/** The window's own state for the row. */
export interface BotApprovalLineLocal {
  /** The answer on its way, if any; every answer button waits for it. */
  readonly sending: BotApprovalLineChoice | null;
  readonly problem: BotApprovalLineProblem | null;
  /** The last Always allow was refused (`not_eligible`): approve once instead. */
  readonly alwaysAllowRefused: boolean;
}

export const BOT_APPROVAL_LINE_IDLE: BotApprovalLineLocal = {
  sending: null,
  problem: null,
  alwaysAllowRefused: false,
};

const LABELS = {
  waiting: 'Waiting for you',
  approve: 'Approve',
  alwaysAllow: 'Always allow',
  decline: 'Decline',
  details: 'Details',
  approved: 'Approved by you',
  approvedAlways: 'Approved · always allowed',
  used: 'Approved · used',
  usedAlways: 'Approved · always allowed · used',
  declined: 'Declined by you',
  expired: 'Expired',
  expiredUnused: 'Approved · expired unused',
  expiredUnusedAlways: 'Approved · always allowed · expired unused',
  runOnce: 'The Bot can run it once.',
  alwaysAllowed: "This Bot won't ask again for this action in this workspace.",
  notAnswered: 'Not answered within 24 hours.',
  stale: "The chat's workspace or account changed.",
  orgLimit: "Your organization's limit applies, so this Bot would still ask.",
  alwaysAllowRefused:
    "Always allow isn't available right now. Approve once instead.",
} as const;

const PROBLEMS: Readonly<Record<BotApprovalLineProblem, string>> = {
  checking: 'Your answer may not have been saved. Checking…',
  'try-again': 'Your answer may not have been saved. Try again.',
  unavailable: "Approvals aren't available right now.",
  'expired-before-answer': 'It expired before your answer.',
};

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function nowNote(now: BotApprovalLineNow, phrase: string): string {
  switch (now.kind) {
    case 'bot-gone':
      return "This Bot can't act now.";
    case 'other-context':
      return "Asked in another workspace or account. The Bot can't use an approval here until you switch back, and it won't try again on its own.";
    case 'wont-run':
      return `${botModeLabel(now.mode)} doesn't allow ${phrase}, so approving won't run it unless the mode changes.`;
    case 'allowed-now':
      return `${botModeLabel(now.mode)} now allows ${phrase}. Approve it here, or ask the Bot to try again.`;
    case 'capped-by-org':
      return `Your organization limits this Bot to ${botModeLabel(now.mode)}.`;
  }
}

/**
 * Characters that reorder or hide text: bidirectional controls and
 * zero-width marks. Bot-written text in the call could otherwise make the
 * person read something else than what is stored.
 */
const HIDDEN_CONTROLS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function escapeHiddenControls(text: string): string {
  return text.replace(
    HIDDEN_CONTROLS,
    (char) =>
      `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}

/** The stored call as indented JSON; text that can't be encoded reads as itself. */
function detailsText(details: unknown): string {
  let text: string;
  try {
    const json = JSON.stringify(details, null, 2);
    text = typeof json === 'string' ? json : String(details);
  } catch {
    text = String(details);
  }
  return escapeHiddenControls(text);
}

interface Outcome {
  readonly status: string;
  readonly detail: string | null;
}

/** The outcome of a row that no longer waits, from the store's state alone. */
function outcome(view: BotApprovalLineView): Outcome {
  const always = view.answer?.alwaysAllow === true;
  const inert = view.alwaysAllow.offered && view.alwaysAllow.orgLimitApplies;
  switch (view.state) {
    case 'approved':
      return always
        ? {
            status: LABELS.approvedAlways,
            detail: inert ? LABELS.orgLimit : LABELS.alwaysAllowed,
          }
        : { status: LABELS.approved, detail: LABELS.runOnce };
    case 'claimed':
      return { status: always ? LABELS.usedAlways : LABELS.used, detail: null };
    case 'declined':
      return { status: LABELS.declined, detail: null };
    case 'expired':
      if (view.answer?.decision === 'approved') {
        return {
          status: always ? LABELS.expiredUnusedAlways : LABELS.expiredUnused,
          detail: null,
        };
      }
      if (view.answer?.decision === 'declined') {
        return { status: LABELS.declined, detail: null };
      }
      return { status: LABELS.expired, detail: LABELS.notAnswered };
    case 'stale':
      return { status: LABELS.expired, detail: LABELS.stale };
    case 'pending':
      // Only a waiting row reaches here through a programming error.
      return { status: LABELS.waiting, detail: null };
  }
}

function button(
  label: string,
  choice: BotApprovalLineChoice,
  local: BotApprovalLineLocal,
  blocked: boolean,
): BotApprovalLineButton {
  return {
    label,
    disabled: blocked || local.sending !== null,
    busy: local.sending === choice,
  };
}

/**
 * The row's content for `BotApprovalLine`. `nowMs` only formats "5m ago";
 * whether a row still waits is the store's `state`, never a clock.
 */
export function deriveBotApprovalLineModel(
  view: BotApprovalLineView,
  local: BotApprovalLineLocal,
  nowMs: number,
): BotApprovalLineContent {
  const phrase = botApprovalClassPhrase(view.actionClass);
  const problem = local.problem === null ? null : PROBLEMS[local.problem];
  const details = detailsText(view.details);
  const note = view.now === null ? null : nowNote(view.now, phrase);

  if (view.state !== 'pending') {
    const { status, detail } = outcome(view);
    // A now-note still matters for an unused approval: it says whether the
    // grant can run. "Allowed now" asks for an approval the row already has,
    // and closed rows carry none.
    const notes =
      view.state === 'approved' &&
      note !== null &&
      view.now?.kind !== 'allowed-now'
        ? [note]
        : [];
    return {
      waiting: false,
      title: capitalize(phrase),
      badge: null,
      status,
      detail,
      notes,
      problem,
      actions: null,
      detailsLabel: LABELS.details,
      details,
    };
  }

  // Buttons wait while an answer is on its way, while the rows are being
  // read again after a lost reply, when approvals can't be reached, and when
  // the Bot can't act.
  const blocked =
    view.now?.kind === 'bot-gone' ||
    local.problem === 'checking' ||
    local.problem === 'unavailable';
  const notes: string[] = note === null ? [] : [note];
  let alwaysAllow: BotApprovalLineButton | null = null;
  if (!view.alwaysAllow.offered) {
    notes.push(`Always allow isn't offered for ${phrase}.`);
  } else {
    const inert = view.alwaysAllow.orgLimitApplies;
    if (inert) notes.push(LABELS.orgLimit);
    else if (local.alwaysAllowRefused) notes.push(LABELS.alwaysAllowRefused);
    alwaysAllow = button(
      LABELS.alwaysAllow,
      'always-allow',
      local,
      blocked || inert || local.alwaysAllowRefused,
    );
  }
  return {
    waiting: true,
    title: `Approve ${phrase}?`,
    badge: LABELS.waiting,
    status: null,
    detail: `Asked on ${botModeLabel(view.requestedMode)} · ${formatRelativeTime(view.createdAt, nowMs)}`,
    notes,
    problem,
    actions: {
      approve: button(LABELS.approve, 'approve', local, blocked),
      alwaysAllow,
      decline: button(LABELS.decline, 'decline', local, blocked),
    },
    detailsLabel: LABELS.details,
    details,
  };
}
