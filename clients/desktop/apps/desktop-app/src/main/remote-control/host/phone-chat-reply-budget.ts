import { serialize } from 'node:v8';
import { TRANSCRIPT_PAGE_SIZE } from '@canopy/agent-transcript/transcript-storage';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

/**
 * A phone's chat reads within what it reads at once (CAN-10193).
 *
 * The mobile core refuses any single message over 12 MiB of V8 bytes, and
 * a refused reply fails the read that asked for it (`reply_too_large`), so a
 * chat whose state or newest page passes that never opens there. For a
 * mobile controller only, the host:
 *
 * - leaves out of `chat:get-state` (and of tabs in `chat:state-changed`)
 *   the tab fields a phone never reads: the agent-send ledger, turn diffs,
 *   turn bookkeeping and the active tab's embedded page, which the phone
 *   reads with `chat:get-transcript-page` instead. A long agent-to-agent
 *   chat's send ledger alone can pass the limit;
 * - fits a `chat:get-transcript-page` reply over {@link PHONE_REPLY_BYTES}:
 *   a message over {@link PHONE_MESSAGE_BYTES} keeps previews of its long
 *   strings, one still over it shows a placeholder, and the oldest messages
 *   are left for the next older page, with `before` moved past them. Only
 *   messages a cursor reaches can be left there; past them, the oldest show
 *   previews, then a placeholder, instead.
 *
 * Every other controller, and a page that already fits, is unchanged.
 */

/** Reply bytes a phone's chat read may take; the 12 MiB limit less room. */
export const PHONE_REPLY_BYTES = 8 * 1024 * 1024;
/** One message's bytes before its long strings become previews. */
export const PHONE_MESSAGE_BYTES = 1024 * 1024;
/** UTF-16 units a long string keeps as its preview. */
export const PHONE_PREVIEW_CHARS = 16 * 1024;

/** Shown in place of a message too large for a phone even as previews. */
export const PHONE_MESSAGE_TOO_LARGE_TEXT =
  'This message is too large to show on this phone. Open the chat on your computer to see it.';

/** Tab fields no phone reads, which can make a state reply too large. */
const PHONE_UNREAD_TAB_FIELDS: readonly string[] = [
  'inputDelivery',
  'turnDiffs',
  'rootTurnInputIds',
  'reducedRootTerminalTurnIds',
  'messages',
  'transcriptWindow',
];

/** A placeholder keeps these, so a hidden or nested message stays so. */
const PHONE_PLACEHOLDER_FIELDS: readonly string[] = [
  'id',
  'role',
  'timestamp',
  'hidden',
  'parentBlockId',
  'parentToolUseId',
  'turnId',
  'userMessageSource',
  'watcherFired',
  'silent',
  'cancelled',
];

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A record built from literals, not a `Date`, `Map` or other instance. */
function isPlainRecord(value: unknown): value is JsonRecord {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function without(record: JsonRecord, fields: readonly string[]): JsonRecord {
  const kept: JsonRecord = {};
  for (const [key, value] of Object.entries(record))
    if (!fields.includes(key)) kept[key] = value;
  return kept;
}

function bytes(value: unknown): number {
  return serialize(value).byteLength;
}

function withoutUnreadFields(tab: JsonRecord): JsonRecord {
  return PHONE_UNREAD_TAB_FIELDS.some((field) => field in tab)
    ? without(tab, PHONE_UNREAD_TAB_FIELDS)
    : tab;
}

function phoneTab(tab: unknown): unknown {
  return isRecord(tab) ? withoutUnreadFields(tab) : tab;
}

/** A `chat:get-state` snapshot without the tab fields a phone never reads. */
function phoneState(state: unknown): unknown {
  if (!isRecord(state)) return state;
  const tabsFile = state.tabsFile;
  return {
    ...state,
    ...(isRecord(tabsFile) && Array.isArray(tabsFile.tabs)
      ? { tabsFile: { ...tabsFile, tabs: tabsFile.tabs.map(phoneTab) } }
      : {}),
  };
}

function phoneChange(change: unknown): unknown {
  if (!isRecord(change)) return change;
  switch (change.type) {
    case 'tab.upserted':
      return { ...change, tab: phoneTab(change.tab) };
    case 'tab.metadata_patched':
      return { ...change, patch: phoneTab(change.patch) };
    default:
      return change;
  }
}

/** The first `units` UTF-16 units, never half a surrogate pair, and `…`. */
function preview(text: string, units: number): string {
  let end = units;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** The value with each string over the preview length cut to its preview. */
function previewStrings(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > PHONE_PREVIEW_CHARS
      ? preview(value, PHONE_PREVIEW_CHARS)
      : value;
  if (Array.isArray(value)) return value.map(previewStrings);
  if (!isPlainRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [key, field] of Object.entries(value))
    out[key] = previewStrings(field);
  // A tool result cut here is marked as it is when output is cut on save.
  if (
    value.type === 'tool_result' &&
    typeof value.output === 'string' &&
    value.output.length > PHONE_PREVIEW_CHARS
  )
    out.outputTruncated = true;
  return out;
}

/** A message's identity, where it shows, and a line saying it is too large. */
function placeholder(message: unknown): JsonRecord {
  const kept: JsonRecord = {};
  if (isRecord(message))
    for (const key of PHONE_PLACEHOLDER_FIELDS)
      if (key in message) kept[key] = message[key];
  return {
    ...kept,
    blocks: [{ type: 'text', text: PHONE_MESSAGE_TOO_LARGE_TEXT }],
  };
}

type Sized = { message: unknown; size: number };

function sized(message: unknown): Sized {
  return { message, size: bytes(message) };
}

/** A message within {@link PHONE_MESSAGE_BYTES}, with its size. */
function phoneMessage(message: unknown): Sized {
  const whole = sized(message);
  if (whole.size <= PHONE_MESSAGE_BYTES || !isRecord(message)) return whole;
  const previewed = sized(previewStrings(message));
  return previewed.size <= PHONE_MESSAGE_BYTES
    ? previewed
    : sized(placeholder(message));
}

/**
 * Whether a read and its page are a plain run of the chat's own transcript,
 * positions `before` onward. A turns view, one turn's page and a child
 * stream's page (paged by `cursor`) are not.
 */
function isPlainPage(page: JsonRecord, args: readonly unknown[]): boolean {
  const request = isRecord(args[0]) ? args[0] : {};
  const target = request.target;
  return (
    (target === undefined || (isRecord(target) && target.kind === 'primary')) &&
    [request.view, request.turnId, request.cursor].every(
      (field) => field === undefined,
    ) &&
    [page.view, page.turnId, page.messageOrdinals, page.cursor].every(
      (field) => field === undefined,
    )
  );
}

/**
 * How many of a plain page's oldest messages a cursor reaches, so they can
 * be left for the next older read. A read with `before` returns only those.
 * A newest read ends with the chat's uncommitted messages, which none
 * reaches: with a `before`, the run ahead of them is a full
 * {@link TRANSCRIPT_PAGE_SIZE}; without one, its length is unknown, so none
 * count. Any other page leaves none out.
 */
function reachableLead(
  page: JsonRecord,
  args: readonly unknown[],
  count: number,
): number {
  if (!isPlainPage(page, args)) return 0;
  const request = args[0];
  if (isRecord(request) && typeof request.before === 'number') return count;
  if (typeof page.before === 'number' && page.before > 0)
    return Math.min(count, TRANSCRIPT_PAGE_SIZE);
  return 0;
}

/**
 * A transcript page within {@link PHONE_REPLY_BYTES}. A plain page's
 * messages start at position `before` (0 without it), so leaving out its
 * oldest `n` reachable messages moves `before` to that position plus `n`:
 * the next older page reads them. Past those, the oldest messages that still
 * do not fit show previews, then a placeholder. The newest message is always
 * kept, as previews when it is over {@link PHONE_MESSAGE_BYTES}.
 */
function phonePage(page: unknown, args: readonly unknown[]): unknown {
  if (!isRecord(page) || !Array.isArray(page.messages)) return page;
  if (bytes(page) <= PHONE_REPLY_BYTES) return page;
  const envelope = without(page, ['messages']);
  if (page.latestHumanMessage !== undefined)
    envelope.latestHumanMessage = phoneMessage(page.latestHumanMessage).message;
  const messages = page.messages.map(phoneMessage);
  const newest = messages.length - 1;
  let total =
    bytes(envelope) + messages.reduce((sum, entry) => sum + entry.size, 0);
  // Leave out the oldest reachable messages for the next older page.
  const lead = Math.min(reachableLead(page, args, messages.length), newest);
  let first = 0;
  while (first < lead && total > PHONE_REPLY_BYTES) {
    total -= messages[first]?.size ?? 0;
    first += 1;
  }
  // Past those, the oldest show previews, then a placeholder, instead.
  const shrinkOldest = (shrink: (message: unknown) => unknown): void => {
    for (let at = first; at < newest && total > PHONE_REPLY_BYTES; at += 1) {
      const entry = messages[at];
      if (entry === undefined) continue;
      const shrunk = sized(shrink(entry.message));
      if (shrunk.size >= entry.size) continue;
      total += shrunk.size - entry.size;
      messages[at] = shrunk;
    }
  };
  shrinkOldest(previewStrings);
  shrinkOldest(placeholder);
  const start = typeof page.before === 'number' ? page.before : 0;
  const before = first > 0 ? start + first : page.before;
  return {
    ...envelope,
    messages: messages.slice(first).map((entry) => entry.message),
    ...(before === undefined ? {} : { before }),
  };
}

/** A chat read's reply as a phone gets it; any other passes through. */
export function projectPhoneChatReply(
  channel: string,
  controllerKind: string,
  args: readonly unknown[],
  result: unknown,
): unknown {
  if (controllerKind !== 'mobile') return result;
  if (channel === IPC_CHANNELS.chatGetState) return phoneState(result);
  if (channel === IPC_CHANNELS.chatGetTranscriptPage)
    return phonePage(result, args);
  return result;
}

/** A `chat:state-changed` push as a phone gets it; any other passes through. */
export function projectPhoneChatPush(
  channel: string,
  controllerKind: string,
  args: unknown[],
): unknown[] {
  if (controllerKind !== 'mobile' || channel !== IPC_CHANNELS.chatStateChanged)
    return args;
  return args.map((event) =>
    isRecord(event) && Array.isArray(event.changes)
      ? { ...event, changes: event.changes.map(phoneChange) }
      : event,
  );
}
