/*
 * CAN-10156 (Bot modes S8): a Bot's decision record and its Override marker,
 * the pure part Electron main and the daemon chat host share (CAN-9199
 * L2-2). The shape is described in desktop-shared's lib/bot-decisions.ts.
 */

/** The closed class of every action a Bot can take (CAN-10154 S3a). */
export const BOT_ACTION_CLASS_IDS = Object.freeze([
  'read',
  'local-change',
  'external',
  'merge',
  'send-message',
  'share-settings-delete',
  'shell',
] as const);
export type BotActionClass = (typeof BOT_ACTION_CLASS_IDS)[number];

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

/** The override IPC's answer. */
export type BotDecisionOverrideResult =
  | { readonly status: 'recorded'; readonly kind: BotDecisionOverrideKind }
  | { readonly status: 'already'; readonly kind: BotDecisionOverrideKind }
  | { readonly status: 'not-found' }
  | { readonly status: 'unavailable' };

/**
 * RecordDecision under any brand (Claude `mcp__<brand>_app_advisor__…`, Codex
 * `<brand>_app_advisor_record_decision`), as getCanonicalAppAdvisorToolKey
 * resolves it; `<brand>` is a brand namespace slug, so the daemon needs none.
 */
export function isRecordDecisionToolName(toolName: string): boolean {
  return (
    /^mcp__[a-z0-9][a-z0-9-]*_app_advisor__RecordDecision$/.test(toolName) ||
    /^[a-z0-9][a-z0-9-]*_app_advisor_record_decision$/.test(toolName)
  );
}

/** The transcript shape the Override scan reads. */
export interface BotDecisionScanMessage {
  readonly role: string;
  readonly blocks: readonly {
    readonly type: string;
    readonly toolUseId?: string;
    readonly toolName?: string;
    readonly input?: unknown;
    readonly inputRef?: unknown;
    readonly isError?: boolean;
    readonly botDecisionOverride?: unknown;
  }[];
}

/** What a chat's history says about one RecordDecision call. */
export function readBotDecisionOverrideState(
  messages: readonly BotDecisionScanMessage[],
  toolUseId: string,
): {
  readonly decisionKind: BotDecisionOverrideKind | null;
  readonly existing: BotDecisionOverrideKind | null;
} {
  let decisionKind: BotDecisionOverrideKind | null = null;
  let recorded = false;
  let succeeded = false;
  let existing: BotDecisionOverrideKind | null = null;
  for (const message of messages) {
    for (const block of message.blocks) {
      if (
        block.type === 'tool_use' &&
        block.toolUseId === toolUseId &&
        block.inputRef === undefined &&
        typeof block.toolName === 'string' &&
        isRecordDecisionToolName(block.toolName)
      ) {
        const decision =
          typeof block.input === 'string'
            ? parseBotDecisionToolInput(block.input)
            : null;
        if (decision) {
          recorded = true;
          decisionKind = botDecisionOverrideKind(decision);
        }
      } else if (
        block.type === 'tool_result' &&
        block.toolUseId === toolUseId &&
        !block.isError
      ) {
        succeeded = true;
      } else if (
        message.role === 'system' &&
        block.type === 'text' &&
        existing === null
      ) {
        const marker = readBotDecisionOverrideMarker(block.botDecisionOverride);
        if (marker?.toolUseId === toolUseId) existing = marker.kind;
      }
    }
  }
  return {
    decisionKind: recorded && succeeded ? decisionKind : null,
    existing,
  };
}

/** The Override's system message. */
export interface BotDecisionOverrideMessage {
  readonly id: string;
  readonly role: 'system';
  readonly timestamp: number;
  readonly blocks: [
    {
      readonly type: 'text';
      readonly text: string;
      readonly verbatim: true;
      readonly botDecisionOverride: BotDecisionOverrideMarker;
    },
  ];
}

/**
 * One Override's commit against a chat's full history: the answer, and the
 * message to append or `null` to write nothing. Electron main and the daemon
 * chat host run it inside their one chat-state transaction, so a repeat
 * finds the first Override and answers `already`.
 */
export function planBotDecisionOverride(
  messages: readonly BotDecisionScanMessage[],
  toolUseId: string,
  timestamp: number,
): {
  readonly result: Exclude<
    BotDecisionOverrideResult,
    { readonly status: 'unavailable' }
  >;
  readonly message: BotDecisionOverrideMessage | null;
} {
  const state = readBotDecisionOverrideState(messages, toolUseId);
  if (state.existing !== null)
    return {
      result: { status: 'already', kind: state.existing },
      message: null,
    };
  if (state.decisionKind === null)
    return { result: { status: 'not-found' }, message: null };
  const kind = state.decisionKind;
  return {
    result: { status: 'recorded', kind },
    message: {
      id: botDecisionOverrideMessageId(toolUseId),
      role: 'system',
      timestamp,
      blocks: [
        {
          type: 'text',
          text: botDecisionOverrideLabel(kind),
          verbatim: true,
          botDecisionOverride: { toolUseId, kind },
        },
      ],
    },
  };
}
