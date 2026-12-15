/*
 * CAN-10156 (Bot modes S8): a Bot's decision event and its Override.
 *
 * A decision is one RecordDecision tool call: its input is the closed record
 * below, and the chat history keeps it with the call. `parseBotDecision` is
 * the one check, run by the tool when it is called and again by the chat row
 * when it reads the call back, so an old or garbled call shows as an
 * ordinary tool call instead.
 *
 * An Override is an appended system message whose text block carries
 * `botDecisionOverride`. Main writes it once per decision and derives its
 * kind from the recorded `undoable`; the person's follow-up message to the
 * Bot then quotes the decision as data.
 */
import { getCanonicalAppAdvisorToolKey } from './app-advisor-tools';
import {
  BOT_ACTION_CLASS_IDS,
  type BotActionClass,
} from './bot-mode-action-classes';

export const BOT_DECISION_WHAT_MAX_LENGTH = 120;
export const BOT_DECISION_REASON_MAX_LENGTH = 240;

export interface BotDecision {
  /** What the Bot did, one line. */
  readonly what: string;
  /** Why, one line. */
  readonly reason: string;
  /** The S3a class of the action it took. */
  readonly actionClass: BotActionClass;
  /** Whether the Bot can undo it with its normal actions. */
  readonly undoable: boolean;
}

const DECISION_KEYS: ReadonlySet<string> = new Set([
  'what',
  'reason',
  'actionClass',
  'undoable',
]);

/**
 * Control characters, line and paragraph separators, and bidi overrides and
 * isolates: a decision is one plain line.
 */
function isOneLineCodePoint(codePoint: number): boolean {
  return !(
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

function isOneLine(text: string): boolean {
  for (const character of text) {
    // The follow-up quotes `what`, so a quote could end the quotation and
    // turn the Bot's words into the person's instruction.
    if (character === '"' || character === '`') return false;
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || !isOneLineCodePoint(codePoint)) return false;
  }
  return true;
}

function readLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > max || !isOneLine(text)) return null;
  return text;
}

function isBotActionClass(value: unknown): value is BotActionClass {
  return (
    typeof value === 'string' &&
    BOT_ACTION_CLASS_IDS.some((actionClass) => actionClass === value)
  );
}

/** The closed decision record, or `null` for anything else. */
export function parseBotDecision(value: unknown): BotDecision | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const keys = Object.keys(value);
  if (keys.length !== DECISION_KEYS.size) return null;
  if (!keys.every((key) => DECISION_KEYS.has(key))) return null;
  const record: Record<string, unknown> = { ...value };
  const what = readLine(record.what, BOT_DECISION_WHAT_MAX_LENGTH);
  const reason = readLine(record.reason, BOT_DECISION_REASON_MAX_LENGTH);
  if (what === null || reason === null) return null;
  if (!isBotActionClass(record.actionClass)) return null;
  if (typeof record.undoable !== 'boolean') return null;
  return {
    what,
    reason,
    actionClass: record.actionClass,
    undoable: record.undoable,
  };
}

/** The decision a persisted tool_use input string holds, or `null`. */
export function parseBotDecisionToolInput(input: string): BotDecision | null {
  try {
    return parseBotDecision(JSON.parse(input));
  } catch {
    return null;
  }
}

/**
 * The decision a chat's tool call records, or `null`: a successful
 * `record_decision` call with a valid record. The Decided row and the rule
 * that keeps it on its own row when a turn folds both read a call through
 * this one check, so the row never shows unfolded only. The call's own
 * tool-use id names it; a read-back result carries no id of its own.
 */
export function readBotDecisionToolCall(
  toolName: string,
  input: string,
  result: { readonly isError: boolean } | undefined,
): BotDecision | null {
  if (
    result === undefined ||
    result.isError ||
    getCanonicalAppAdvisorToolKey(toolName) !== 'record_decision'
  ) {
    return null;
  }
  return parseBotDecisionToolInput(input);
}

export type BotDecisionOverrideKind = 'undo' | 'dont-repeat';

/** The marker an Override's system text block carries. */
export interface BotDecisionOverrideMarker {
  readonly toolUseId: string;
  readonly kind: BotDecisionOverrideKind;
}

export function botDecisionOverrideKind(
  decision: BotDecision,
): BotDecisionOverrideKind {
  return decision.undoable ? 'undo' : 'dont-repeat';
}

/** The marker's shape, checked when it is read back. */
export function readBotDecisionOverrideMarker(
  value: unknown,
): BotDecisionOverrideMarker | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  if (typeof record.toolUseId !== 'string' || record.toolUseId.length === 0)
    return null;
  if (record.kind !== 'undo' && record.kind !== 'dont-repeat') return null;
  return { toolUseId: record.toolUseId, kind: record.kind };
}

/** The Override's id in the transcript: one per decision. */
export function botDecisionOverrideMessageId(toolUseId: string): string {
  return `bot-decision-override:${toolUseId}`;
}

/** What the row says once overridden; also the marker's system text. */
export function botDecisionOverrideLabel(
  kind: BotDecisionOverrideKind,
): string {
  return kind === 'undo'
    ? 'Undo requested'
    : "Won't do this again in this chat";
}

/**
 * The person's follow-up to the Bot. The decision's text is the Bot's own
 * words, so it is quoted as data, never phrased as an instruction.
 */
export function botDecisionOverrideFollowUp(
  kind: BotDecisionOverrideKind,
  decision: BotDecision,
): string {
  return kind === 'undo'
    ? `Override: undo your decision "${decision.what}".`
    : `Override: don't do this again in this chat ("${decision.what}").`;
}

/** The override IPC's answer. */
export type BotDecisionOverrideResult =
  | { readonly status: 'recorded'; readonly kind: BotDecisionOverrideKind }
  | { readonly status: 'already'; readonly kind: BotDecisionOverrideKind }
  | { readonly status: 'not-found' }
  | { readonly status: 'unavailable' };
