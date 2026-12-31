import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import type { BotModeNudgeOutcomes } from '@canopy/protocol/bots/bot-mode-nudge';
import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';

export type BotApprovalViewState =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'claimed'
  | 'expired'
  | 'stale';

export type BotApprovalViewNow =
  | { readonly kind: 'bot-gone' }
  | { readonly kind: 'other-context' }
  | { readonly kind: 'wont-run'; readonly mode: BotMode }
  | { readonly kind: 'allowed-now'; readonly mode: BotMode }
  | { readonly kind: 'capped-by-org'; readonly mode: BotMode };

export type BotApprovalViewAlwaysAllow =
  | { readonly offered: false }
  | { readonly offered: true; readonly orgLimitApplies: boolean };

export interface BotApprovalViewUploadFile {
  readonly name: string;
  readonly displayPath: string;
  readonly sizeBytes: number;
}

export interface BotApprovalViewUpload {
  readonly botId: string;
  readonly origin: string;
  readonly topOrigin: string;
  readonly files: readonly BotApprovalViewUploadFile[];
  readonly folderChoices: readonly string[];
  readonly savedFolder: string | null;
  readonly waiting: boolean;
}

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
  readonly details: unknown;
  readonly now: BotApprovalViewNow | null;
  readonly alwaysAllow: BotApprovalViewAlwaysAllow;
  readonly upload?: BotApprovalViewUpload | null;
}

export interface BotApprovalChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type BotApprovalsListResponse =
  | {
      readonly kind: 'ok';
      readonly rows: readonly BotApprovalRowView[];
      readonly nudge: BotModeNudgeOutcomes | null;
    }
  | { readonly kind: 'unavailable' };

export interface BotApprovalsAnswerRequest {
  readonly chat: BotApprovalChat;
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly decision: 'approved' | 'declined';
  readonly alwaysAllow?: boolean;
  readonly uploadFolder?: string | null;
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

export type BotApprovalsChangedEvent = BotApprovalChat;

export type BotRuleScope =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

export interface BotUploadRuleView {
  readonly ruleId: string;
  readonly botId: string;
  readonly origin: string;
  readonly path: string | null;
  readonly scope: BotRuleScope;
  readonly createdAt: string;
}

export interface BotModeExceptionView {
  readonly botId: string;
  readonly actionKey: string;
  readonly actionClass: string;
  readonly scope: BotRuleScope;
  readonly createdAt: string;
}

export type BotRulesListResponse =
  | {
      readonly kind: 'ok';
      readonly uploadRules: readonly BotUploadRuleView[];
      readonly exceptions: readonly BotModeExceptionView[];
    }
  | { readonly kind: 'unavailable' };

export type BotRuleTarget =
  | { readonly kind: 'upload'; readonly ruleId: string }
  | {
      readonly kind: 'mode-exception';
      readonly botId: string;
      readonly actionKey: string;
      readonly scope: BotRuleScope;
    };

export type BotRuleRemoveResponse = {
  readonly kind: 'removed' | 'not_found' | 'unavailable' | 'outcome_unknown';
};

export interface BotApprovalsApi {
  list(chat: BotApprovalChat): Promise<BotApprovalsListResponse>;
  answer(
    request: BotApprovalsAnswerRequest,
  ): Promise<BotApprovalsAnswerResponse>;
  onChanged(listener: (event: BotApprovalsChangedEvent) => void): () => void;
  listRules(): Promise<BotRulesListResponse>;
  removeRule(target: BotRuleTarget): Promise<BotRuleRemoveResponse>;
  onRulesChanged(listener: () => void): () => void;
}

export interface BotApprovalViews {
  readonly rows: readonly BotApprovalRowView[];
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
  return current !== undefined && current.revision > incoming.revision
    ? current
    : incoming;
}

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

export function readBotApprovalRefusal(
  toolName: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
): string | null {
  return getCanonicalAppAdvisorToolKey(toolName) === null
    ? null
    : readBotApprovalRefusalOutput(result);
}
