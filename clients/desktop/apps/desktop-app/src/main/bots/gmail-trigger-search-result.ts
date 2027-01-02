import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { isBotGmailLabel } from '@canopy/protocol/bots/bot-triggers';

const GMAIL_SEARCH_PAGE_SIZE = 25;
const GMAIL_SEARCH_VIEW = 'THREAD_VIEW_SUMMARY';
const GMAIL_SEARCH_MAX_THREADS = 50;
const GMAIL_PAGE_TOKEN_MAX = 1024;
const GMAIL_RESULT_TEXT_MAX = 2_000_000;
const GMAIL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_TOKEN = /^[\x21-\x7e]+$/;
const ADDRESS = /^[^\s@<>"'(),;:\\[\]]+@[^\s@<>"'(),;:\\[\]]+$/;
const ADDRESS_MAX = 254;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SUBJECT_MAX = 250;
const SNIPPET_MAX = 300;
const SENDER_NAME_MAX = 100;
const SKIPPED_LABELS = new Set(['SENT', 'DRAFT', 'SPAM', 'TRASH']);
const UNSAFE_TEXT =
  // eslint-disable-next-line no-control-regex -- control characters are what it replaces
  /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export interface GmailSearchRequest {
  readonly afterEpochSeconds: number;
  readonly label: string | null;
  readonly pageToken: string | null;
}

export interface GmailSearchInput {
  readonly query: string;
  readonly pageSize: number;
  readonly view: string;
  readonly pageToken?: string;
}

export interface GmailMailRecord {
  readonly messageId: string;
  readonly threadId: string;
  readonly subject: string;
  readonly senderAddress: string;
  readonly senderName: string | null;
  readonly receivedAt: string;
  readonly snippet: string;
  readonly url: string | null;
}

export interface GmailSearchPage {
  readonly messages: readonly GmailMailRecord[];
  readonly skipped: number;
  readonly nextPageToken: string | null;
}

export function gmailSearchInput(
  request: GmailSearchRequest,
): GmailSearchInput {
  const after = request.afterEpochSeconds;
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error('A Gmail search needs a whole-second time.');
  if (request.label !== null && !isBotGmailLabel(request.label))
    throw new Error('A Gmail search label must be a saved label.');
  const token = request.pageToken;
  if (token !== null && !isPageToken(token))
    throw new Error('A Gmail page token must be one Gmail returned.');
  const query =
    request.label === null
      ? `after:${after} in:inbox -in:sent`
      : `after:${after} label:"${request.label}"`;
  return {
    query,
    pageSize: GMAIL_SEARCH_PAGE_SIZE,
    view: GMAIL_SEARCH_VIEW,
    ...(token === null ? {} : { pageToken: token }),
  };
}

function isPageToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= GMAIL_PAGE_TOKEN_MAX &&
    PAGE_TOKEN.test(value)
  );
}

function isSameInput(actual: unknown, expected: GmailSearchInput): boolean {
  if (!isRecord(actual)) return false;
  const keys = Object.keys(expected);
  if (Object.keys(actual).length !== keys.length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(actual, key) &&
      actual[key] === Reflect.get(expected, key),
  );
}

function topLevelBlocks(event: unknown, type: string): unknown[] {
  if (!isRecord(event) || event.type !== type) return [];
  if (event.parent_tool_use_id !== null) return [];
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content;
}

function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  let text = '';
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text') return null;
    if (typeof block.text !== 'string') return null;
    text += block.text;
  }
  return text;
}

export type GmailSearchPair =
  | { readonly kind: 'paired'; readonly text: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'unverified' }
  | { readonly kind: 'failed' };

export function pairedSearchResult(
  events: readonly unknown[],
  tool: string,
  input: GmailSearchInput,
): GmailSearchPair {
  let callId: string | null = null;
  for (const event of events) {
    if (callId === null) {
      for (const block of topLevelBlocks(event, 'assistant')) {
        if (!isRecord(block) || block.type !== 'tool_use') continue;
        if (block.name !== tool) continue;
        if (typeof block.id !== 'string' || block.id.length === 0)
          return { kind: 'unverified' };
        if (!isSameInput(block.input, input)) return { kind: 'unverified' };
        callId = block.id;
        break;
      }
      continue;
    }
    for (const block of topLevelBlocks(event, 'user')) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;
      if (block.tool_use_id !== callId) continue;
      if (block.is_error === true) return { kind: 'failed' };
      const text = resultText(block.content);
      return text === null ? { kind: 'unverified' } : { kind: 'paired', text };
    }
  }
  return { kind: 'pending' };
}

function displayText(value: string, max: number): string {
  const clean = value.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(clean);
  return points.length <= max ? clean : points.slice(0, max).join('');
}

function gmailLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' &&
    url.hostname === 'mail.google.com' &&
    url.port === '' &&
    url.username === '' &&
    url.password === ''
    ? url.href
    : null;
}

function senderName(
  message: Record<string, unknown>,
  address: string,
): string | null {
  const names = message.addressDisplayNames;
  if (!Array.isArray(names)) return null;
  for (const entry of names) {
    if (!isRecord(entry) || typeof entry.emailAddress !== 'string') continue;
    if (entry.emailAddress.toLowerCase() !== address) continue;
    if (typeof entry.displayName !== 'string') return null;
    const name = displayText(entry.displayName, SENDER_NAME_MAX);
    return name.length > 0 ? name : null;
  }
  return null;
}

function optionalText(value: unknown): string | null {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : null;
}

function mailRecord(
  message: unknown,
  threadId: string,
  threadUrl: string | null,
  observedAtMs: number,
): GmailMailRecord | null {
  if (!isRecord(message)) return null;
  const { id, sender, date, labelIds, subject, snippet } = message;
  if (typeof id !== 'string' || !GMAIL_ID.test(id)) return null;
  if (!Array.isArray(labelIds) || !labelIds.every((l) => typeof l === 'string'))
    return null;
  if (labelIds.some((label) => SKIPPED_LABELS.has(label))) return null;
  if (typeof sender !== 'string' || sender.length > ADDRESS_MAX) return null;
  const address = sender.toLowerCase();
  if (!ADDRESS.test(address)) return null;
  if (typeof date !== 'string' || !RFC3339_UTC.test(date)) return null;
  const dateMs = Date.parse(date);
  if (!Number.isFinite(dateMs)) return null;
  const subjectText = optionalText(subject);
  const snippetText = optionalText(snippet);
  if (subjectText === null || snippetText === null) return null;
  return {
    messageId: id,
    threadId,
    subject: displayText(subjectText, SUBJECT_MAX),
    senderAddress: address,
    senderName: senderName(message, address),
    receivedAt: new Date(Math.min(dateMs, observedAtMs)).toISOString(),
    snippet: displayText(snippetText, SNIPPET_MAX),
    url: gmailLink(message.viewUrl) ?? threadUrl,
  };
}

export function parseGmailSearchResult(
  text: string,
  observedAt: Date,
): GmailSearchPage | null {
  if (text.length > GMAIL_RESULT_TEXT_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { threads, nextPageToken } = value;
  const list: unknown[] | null =
    threads === undefined ? [] : Array.isArray(threads) ? threads : null;
  if (list === null || list.length > GMAIL_SEARCH_MAX_THREADS) return null;
  let token: string | null = null;
  if (nextPageToken !== undefined) {
    if (!isPageToken(nextPageToken)) return null;
    token = nextPageToken;
  }
  const observedAtMs = observedAt.getTime();
  const messages: GmailMailRecord[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const thread of list) {
    if (!isRecord(thread)) return null;
    const threadMessages: unknown[] | null =
      thread.messages === undefined
        ? []
        : Array.isArray(thread.messages)
          ? thread.messages
          : null;
    if (threadMessages === null) return null;
    const threadId = thread.id;
    if (typeof threadId !== 'string' || !GMAIL_ID.test(threadId)) {
      skipped += threadMessages.length;
      continue;
    }
    const threadUrl = gmailLink(thread.viewUrl);
    for (const message of threadMessages) {
      const record = mailRecord(message, threadId, threadUrl, observedAtMs);
      if (record === null || seen.has(record.messageId)) {
        skipped += 1;
        continue;
      }
      seen.add(record.messageId);
      messages.push(record);
    }
  }
  return {
    messages,
    skipped,
    nextPageToken: token,
  };
}
