import { serialize } from 'node:v8';
import { TRANSCRIPT_PAGE_SIZE } from '@canopy/agent-transcript/transcript-storage';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

export const PHONE_REPLY_BYTES = 8 * 1024 * 1024;
const PHONE_PREVIEW_CHARS: readonly number[] = [
  256 * 1024,
  64 * 1024,
  16 * 1024,
  4 * 1024,
  1024,
  256,
];

const PHONE_UNREAD_TAB_FIELDS: readonly string[] = [
  'inputDelivery',
  'turnDiffs',
  'rootTurnInputIds',
  'reducedRootTerminalTurnIds',
  'messages',
  'transcriptWindow',
];

const PHONE_WHOLE_FIELDS: ReadonlySet<string> = new Set([
  'fullOutputRef',
  'visualRef',
]);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function preview(text: string, units: number): string {
  let end = units;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function previewStrings(value: unknown, chars: number): unknown {
  if (typeof value === 'string')
    return value.length > chars ? preview(value, chars) : value;
  if (Array.isArray(value))
    return value.map((entry) => previewStrings(entry, chars));
  if (!isPlainRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === 'dataUrl' && typeof field === 'string' && field.length > chars)
      continue;
    out[key] = PHONE_WHOLE_FIELDS.has(key)
      ? field
      : previewStrings(field, chars);
  }
  if (
    value.type === 'tool_result' &&
    typeof value.output === 'string' &&
    value.output.length > chars
  )
    out.outputTruncated = true;
  return out;
}

type Sized = { message: unknown; size: number };

function sized(message: unknown): Sized {
  return { message, size: bytes(message) };
}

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

function phonePage(page: unknown, args: readonly unknown[]): unknown {
  if (!isRecord(page) || !Array.isArray(page.messages)) return page;
  if (bytes(page) <= PHONE_REPLY_BYTES) return page;
  const envelope = without(page, ['messages']);
  const messages = page.messages.map(sized);
  const newest = messages.length - 1;
  let total =
    bytes(envelope) + messages.reduce((sum, entry) => sum + entry.size, 0);
  const lead = Math.min(reachableLead(page, args, messages.length), newest);
  let first = 0;
  while (first < lead && total > PHONE_REPLY_BYTES) {
    total -= messages[first]?.size ?? 0;
    first += 1;
  }
  for (const chars of PHONE_PREVIEW_CHARS) {
    if (total <= PHONE_REPLY_BYTES) break;
    if (envelope.latestHumanMessage !== undefined) {
      total -= bytes(envelope);
      envelope.latestHumanMessage = previewStrings(
        envelope.latestHumanMessage,
        chars,
      );
      total += bytes(envelope);
    }
    for (let at = first; at <= newest && total > PHONE_REPLY_BYTES; at += 1) {
      const entry = messages[at];
      if (entry === undefined) continue;
      const shrunk = sized(previewStrings(entry.message, chars));
      if (shrunk.size >= entry.size) continue;
      total += shrunk.size - entry.size;
      messages[at] = shrunk;
    }
  }
  const start = typeof page.before === 'number' ? page.before : 0;
  const before = first > 0 ? start + first : page.before;
  return {
    ...envelope,
    messages: messages.slice(first).map((entry) => entry.message),
    ...(before === undefined ? {} : { before }),
  };
}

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
