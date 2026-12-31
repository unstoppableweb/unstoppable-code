import type { SessionGrant } from '../transport/session-manager';

/**
 * Host-only provenance stays on this computer (CAN-8335): which inputs,
 * answers and turns another computer drove decides this computer's
 * host-only actions, and no controller reads it. Every push and invoke
 * result a controller receives drops it, on every channel, so a new channel
 * can't carry it by being left off a list.
 *
 * A field is dropped by where a record sits, never by its shape, so a tab
 * whose transcript wasn't loaded loses its latch too. A tool call's input
 * and arguments are the tool's own content and are never entered. This
 * computer's values are unchanged.
 */

/** Depth bound: chat payloads nest tabs, messages and blocks well within it. */
const MAX_DEPTH = 16;

/** Where a record sits, and so which host-only field it may carry. */
type Position =
  | 'tab'
  | 'tabs'
  | 'message'
  | 'messages'
  | 'question'
  | 'questions'
  | 'queued-rows'
  | 'queued-row'
  | 'ledger'
  | 'ledger-rows'
  | 'ledger-row'
  | 'ledger-attempts'
  | 'ledger-attempt'
  | 'queue-intent'
  | 'request'
  | 'other';

/** The host-only keys a record at this position carries. */
const HOST_ONLY_KEYS: Partial<Record<Position, readonly string[]>> = {
  tab: ['remoteTurnLatch', 'remoteTurnPendingBind'],
  // The Bots that started an agent's input (CAN-10162).
  message: ['remoteInput', 'botModeOrigins'],
  // The sender's name is display-only on this computer's held row (CAN-7947).
  request: [
    'remoteInput',
    'remoteSenderLabel',
    'queuedPlanImplementation',
    'botModeOrigins',
    'legacyCodexEffort',
  ],
  question: ['remoteAnswerTurnId'],
  // Who asked for a Queue (CAN-8457).
  'queue-intent': ['remote'],
};

/** The position an array's items take. */
const ITEM_POSITION: Partial<Record<Position, Position>> = {
  tabs: 'tab',
  messages: 'message',
  questions: 'question',
  'queued-rows': 'queued-row',
  'ledger-rows': 'ledger-row',
  'ledger-attempts': 'ledger-attempt',
};

/** Keys whose value is a tool's own content, never a chat record. */
const TOOL_CONTENT_KEYS: ReadonlySet<string> = new Set(['input', 'arguments']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The position a child takes under its parent. */
function childPosition(
  parent: Record<string, unknown>,
  key: string,
  position: Position,
): Position {
  switch (key) {
    case 'tabs':
      return 'tabs';
    // A change's tab, an archived entry's tab, a created tab.
    case 'tab':
      return 'tab';
    // A tab metadata patch carries the latch too.
    case 'patch':
      return parent.type === 'tab.metadata_patched' ? 'tab' : 'other';
    case 'messages':
    case 'canopy_persisted_messages':
      return 'messages';
    // A change's message, and a page's sticky latest prompt (also inside a
    // tab's transcript window).
    case 'message':
    case 'latestHumanMessage':
      return 'message';
    case 'pendingQuestions':
      return 'questions';
    case 'question':
      return 'question';
    case 'queuedMessages':
      return 'queued-rows';
    case 'inputDelivery':
      return 'ledger';
    case 'rows':
      return position === 'ledger' ? 'ledger-rows' : 'other';
    case 'request':
      return position === 'queued-row' ? 'request' : 'other';
    case 'payload':
      return position === 'ledger-row' ? 'request' : 'other';
    case 'attempts':
      return position === 'ledger-row' ? 'ledger-attempts' : 'other';
    case 'queueIntent':
      return position === 'ledger-row' ? 'queue-intent' : 'other';
    case 'payloadSnapshot':
      return position === 'ledger-attempt' ? 'request' : 'other';
    default:
      return 'other';
  }
}

function strip(
  value: unknown,
  depth: number,
  position: Position,
  includeVerificationLink: boolean,
): unknown {
  if (depth > MAX_DEPTH) return value;
  // Binary payloads (a document preview, say) carry no chat records.
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) {
    const itemPosition = ITEM_POSITION[position] ?? 'other';
    let changed = false;
    const items = value.map((item) => {
      const next = strip(
        item,
        depth + 1,
        itemPosition,
        includeVerificationLink,
      );
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  if (!isRecord(value)) return value;
  const dropped = HOST_ONLY_KEYS[position];
  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (dropped?.includes(key)) {
      changed = true;
      continue;
    }
    // Raw provider events and durable text blocks carry the same challenge.
    // Leave the marker and its adjacent guidance, never a query-bearing URL.
    if (
      !includeVerificationLink &&
      (key === 'canopy_antigravity_verification' ||
        key === 'antigravityVerification') &&
      isRecord(child) &&
      'url' in child
    ) {
      result[key] = {};
      changed = true;
      continue;
    }
    const next = TOOL_CONTENT_KEYS.has(key)
      ? child
      : strip(
          child,
          depth + 1,
          childPosition(value, key, position),
          includeVerificationLink,
        );
    if (next !== child) changed = true;
    result[key] = next;
  }
  return changed ? result : value;
}

/** A push or invoke result as a controller may receive it. */
export function projectControllerHostOnly(
  value: unknown,
  grant?: SessionGrant | null,
): unknown {
  // The relay routes only within the authenticated user's devices. Only a
  // directly pinned, authenticated interactive surface can open this link;
  // a delegated hosted agent or a legacy, unknown profile cannot.
  const includeVerificationLink =
    grant?.kindAuthenticated === true &&
    grant.rootDeviceId === null &&
    (grant.kind === 'browser' || grant.kind === 'desktop');
  return strip(value, 0, 'other', includeVerificationLink);
}
