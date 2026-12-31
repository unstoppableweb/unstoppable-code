import { botApprovalClassPhrase } from '@canopy/protocol/bots/bot-approval-phrases';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotApprovalRow } from '@canopy/protocol/canopy-core';
import type {
  BotApprovalLineButton,
  BotApprovalLineContent,
  BotApprovalLineUploadContent,
} from '@canopy/ui-shared/components/bots';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { formatTransferBytes } from '@canopy/ui-shared/lib/format-transfer-bytes';
import { botModeLabel } from '../bot-mode/bot-mode-copy';

export type BotApprovalLineState = BotApprovalRow['state'];

export type BotApprovalLineNow =
  | { readonly kind: 'bot-gone' }
  | { readonly kind: 'other-context' }
  | { readonly kind: 'wont-run'; readonly mode: BotMode }
  | { readonly kind: 'allowed-now'; readonly mode: BotMode }
  | { readonly kind: 'capped-by-org'; readonly mode: BotMode };

export type BotApprovalLineAlwaysAllow =
  | { readonly offered: false }
  | { readonly offered: true; readonly orgLimitApplies: boolean };

export interface BotApprovalLineUploadView {
  readonly origin: string;
  readonly topOrigin: string;
  readonly files: readonly {
    readonly name: string;
    readonly displayPath: string;
    readonly sizeBytes: number;
  }[];
  readonly folderChoices: readonly string[];
  readonly savedFolder: string | null;
  readonly waiting: boolean;
}

export interface BotApprovalLineView {
  readonly state: BotApprovalLineState;
  readonly actionClass: string;
  readonly requestedMode: BotMode;
  readonly createdAt: string;
  readonly answer: {
    readonly decision: 'approved' | 'declined';
    readonly alwaysAllow: boolean;
  } | null;
  readonly details: unknown;
  readonly now: BotApprovalLineNow | null;
  readonly alwaysAllow: BotApprovalLineAlwaysAllow;
  readonly upload?: BotApprovalLineUploadView | null;
}

export type BotApprovalLineChoice = 'approve' | 'always-allow' | 'decline';

export type BotApprovalLineProblem =
  | 'checking'
  | 'try-again'
  | 'unavailable'
  | 'expired-before-answer';

export interface BotApprovalLineLocal {
  readonly sending: BotApprovalLineChoice | null;
  readonly problem: BotApprovalLineProblem | null;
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

const HIDDEN_CONTROLS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function escapeHiddenControls(text: string): string {
  return text.replace(
    HIDDEN_CONTROLS,
    (char) =>
      `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}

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

const UPLOAD_VISIBLE_FILES = 4;

export function botApprovalSiteHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

function uploadTitle(upload: BotApprovalLineUploadView): string {
  const host = botApprovalSiteHost(upload.origin);
  const only = upload.files.length === 1 ? upload.files[0] : undefined;
  return only !== undefined
    ? `Upload ${only.name} to ${host}?`
    : `Upload ${upload.files.length} files to ${host}?`;
}

function uploadContent(
  upload: BotApprovalLineUploadView,
  botName: string,
  formOffered: boolean,
): BotApprovalLineUploadContent {
  const host = botApprovalSiteHost(upload.origin);
  const topHost = botApprovalSiteHost(upload.topOrigin);
  const framed = upload.origin !== upload.topOrigin;
  const total = upload.files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const to = framed ? `To ${host} on ${topHost}` : `To ${host}`;
  const count = upload.files.length;
  return {
    files: upload.files.map((file) => ({
      path: file.displayPath,
      size: formatTransferBytes(file.sizeBytes),
    })),
    visibleCount: UPLOAD_VISIBLE_FILES,
    showAllLabel:
      count > UPLOAD_VISIBLE_FILES ? `Show all ${count} files` : null,
    site:
      count > 1
        ? `${to} · ${count} files, ${formatTransferBytes(total)} total`
        : to,
    frameNote: framed
      ? `The upload form comes from ${host}, inside the ${topHost} page.`
      : null,
    form: formOffered
      ? {
          title: LABELS.alwaysAllow,
          appliesLabel: 'Applies to',
          appliesValue: `Only ${botName} on ${host}`,
          covers: `Covers ${botName}'s chats only. Other Bots and your own chats still ask.`,
          folderLabel: 'Only files in',
          folderChoices: upload.folderChoices,
          anyFile: `This covers any file ${botName} uploads to ${host}.`,
          footnote:
            'Saving also approves this upload. A deny rule still wins. Remove it any time in Settings › Permissions.',
          cancel: 'Cancel',
          save: 'Save',
        }
      : null,
  };
}

function uploadOutcome(
  view: BotApprovalLineView,
  upload: BotApprovalLineUploadView,
  botName: string,
): Outcome {
  const always = view.answer?.alwaysAllow === true;
  const host = botApprovalSiteHost(upload.origin);
  const alwaysDetail =
    upload.savedFolder === null
      ? `${botName} won't ask again to upload files to ${host}.`
      : `${botName} won't ask again to upload files in ${upload.savedFolder} to ${host}.`;
  switch (view.state) {
    case 'approved':
      return always
        ? { status: LABELS.approvedAlways, detail: alwaysDetail }
        : { status: LABELS.approved, detail: `${botName} can attach it once.` };
    case 'claimed':
      return {
        status: always ? LABELS.usedAlways : LABELS.used,
        detail: always ? alwaysDetail : null,
      };
    case 'declined':
      return { status: LABELS.declined, detail: 'Nothing was uploaded.' };
    default:
      return outcome(view);
  }
}

export function deriveBotApprovalLineModel(
  view: BotApprovalLineView,
  local: BotApprovalLineLocal,
  nowMs: number,
  botName = 'This Bot',
): BotApprovalLineContent {
  const upload = view.upload ?? null;
  const phrase =
    upload === null ? botApprovalClassPhrase(view.actionClass) : 'this upload';
  const problem = local.problem === null ? null : PROBLEMS[local.problem];
  const details = detailsText(view.details);
  const note = view.now === null ? null : nowNote(view.now, phrase);

  if (view.state !== 'pending') {
    const { status, detail } =
      upload === null ? outcome(view) : uploadOutcome(view, upload, botName);
    const notes =
      view.state === 'approved' &&
      note !== null &&
      view.now?.kind !== 'allowed-now'
        ? [note]
        : [];
    return {
      waiting: false,
      title: upload === null ? capitalize(phrase) : uploadTitle(upload),
      badge: null,
      status,
      detail,
      notes,
      problem,
      actions: null,
      detailsLabel: LABELS.details,
      details,
      upload: upload === null ? null : uploadContent(upload, botName, false),
    };
  }

  const blocked =
    view.now?.kind === 'bot-gone' ||
    local.problem === 'checking' ||
    local.problem === 'unavailable';
  const notes: string[] = note === null ? [] : [note];
  if (upload !== null && !upload.waiting)
    notes.push(
      `The app restarted and stopped this upload. If you approve, ${botName} tries once more, unless the run had already changed the page.`,
    );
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
  const formOffered =
    upload !== null &&
    alwaysAllow !== null &&
    !alwaysAllow.disabled &&
    view.alwaysAllow.offered;
  return {
    waiting: true,
    title: upload === null ? `Approve ${phrase}?` : uploadTitle(upload),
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
    upload:
      upload === null ? null : uploadContent(upload, botName, formOffered),
  };
}
