// ---------------------------------------------------------------------------
// What the Slack reply worker (CAN-7608) posts, and how it reads in Slack.
//
// - Only the final answer of a completed turn: the last assistant message
//   with text. Earlier narration, tool calls, tool output and thinking are
//   never posted.
// - Model text is converted from Markdown to Slack's `mrkdwn` by a small
//   hand-written converter. Every text token is escaped, and the only control
//   sequences in the output are the ones built here, so model output can
//   never produce `<!here>`, `<!channel>`, a user mention or a disguised link
//   (link text that reads as another address shows the target instead).
//   The converter walks each line without backtracking patterns; emphasis
//   rescans the rest of its line, so a line costs at most quadratic time in
//   its length. Its input is cut to the budget first, so a long message
//   can't stall the handler.
// - A best-effort task handoff note from the turn's `DispatchAction` call,
//   and whether that call armed a completion watcher, so a result follows.
// - The no-reply marker a follow-up's turn may answer with (CAN-7832).
//
// Pure: no I/O, never throws.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  buildInjectedToolNamesForBrand,
  type BrandCore,
} from '@canopy/protocol/brand';
import { SLACK_NO_REPLY_MARKER } from '@canopy/protocol/remote-control/channels';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import { escapeSlackText } from './dispatch-copy';

/** The body's cap; the mention and notes stay under 500 more (Slack: 4,000). */
export const SLACK_REPLY_BODY_MAX = 3_500;
/** The longest task title the handoff note shows. */
export const SLACK_REPLY_HANDOFF_TITLE_MAX = 120;
/** How many times the source budget shrinks before the token fallback. */
const SHRINK_ROUNDS = 3;
/** Emphasis nesting the converter follows; deeper markers stay as text. */
const MAX_INLINE_DEPTH = 3;

// ---------------------------------------------------------------------------
// The final answer
// ---------------------------------------------------------------------------

/**
 * The turn's final answer: the last assistant message whose status isn't
 * `cancelled` and whose text is non-empty after trimming, or null.
 */
export function finalAnswerText(
  reply: readonly RemoteControlChatMessage[],
): string | null {
  for (let index = reply.length - 1; index >= 0; index -= 1) {
    const message = reply[index];
    if (message === undefined) continue;
    if (message.role !== 'assistant' || message.status === 'cancelled') {
      continue;
    }
    const text = message.text.trim();
    if (text !== '') return text;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Markdown to mrkdwn
// ---------------------------------------------------------------------------

/** One atomic piece of output; a truncation never cuts inside one. */
interface Token {
  readonly text: string;
  /** Set on fence delimiters, so a cut can close an open fence. */
  readonly fence?: 'open' | 'close';
}

function isWhitespace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** Escaped plain text, split into words so a cut lands between words. */
function textTokens(text: string, out: Token[]): void {
  if (text === '') return;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === ' ' && index + 1 > start) {
      out.push({ text: escapeSlackText(text.slice(start, index + 1)) });
      start = index + 1;
    }
  }
  if (start < text.length)
    out.push({ text: escapeSlackText(text.slice(start)) });
}

/** Encodes what would end Slack's `<url|text>` early, then escapes `&`. */
function slackUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // `https://trusted.example@evil.example` shows one host and opens another.
  if (url.username !== '' || url.password !== '') return null;
  return url.href
    .replaceAll('|', '%7C')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('&', '&amp;');
}

/** `[text](url)` at `start`, or null. One level of parentheses in the URL. */
function readLink(
  line: string,
  start: number,
): { readonly end: number; readonly token: string } | null {
  const closeText = line.indexOf(']', start + 1);
  if (closeText === -1 || line[closeText + 1] !== '(') return null;
  let depth = 0;
  let index = closeText + 2;
  for (; index < line.length; index += 1) {
    const char = line[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      if (depth === 0) break;
      depth -= 1;
    } else if (char === ' ') return null;
  }
  if (index >= line.length) return null;
  const text = line.slice(start + 1, closeText);
  const raw = line.slice(closeText + 2, index);
  const url = slackUrl(raw);
  if (url === null || text.trim() === '') return null;
  if (disguisesLink(text, raw)) return { end: index + 1, token: `<${url}>` };
  return { end: index + 1, token: `<${url}|${escapeSlackText(text)}>` };
}

/** The host without a leading `www.`, or null when `value` isn't a URL. */
function linkHost(value: string): string | null {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/**
 * Whether one word of link text reads as an address (`https://a.example`,
 * `www.a.example/login`, `a.example`, `bank.рф`, `10.0.0.1`) other than
 * `targetHost`. It reads as one from the word as written, since parsing
 * turns a non-ASCII top-level label into punycode.
 */
function namesOtherHost(word: string, targetHost: string | null): boolean {
  const hasScheme = /^https?:\/\//i.test(word);
  const hostPart = word.replace(/^https?:\/\//i, '').split(/[/?#:]/)[0] ?? '';
  const segments = hostPart.split('.');
  const top = segments[segments.length - 1] ?? '';
  const addressLike =
    hasScheme ||
    (segments.length > 1 && /^(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu.test(top)) ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostPart);
  if (!addressLike) return false;
  // An address that won't parse can't be checked, so it counts as another.
  const shownHost = linkHost(hasScheme ? word : `https://${word}`);
  return shownHost === null || shownHost !== targetHost;
}

/**
 * Whether any word of the link text reads as an address other than the
 * link's target. Slack shows only the text, so such a link shows its target
 * instead.
 */
function disguisesLink(text: string, rawUrl: string): boolean {
  const targetHost = linkHost(rawUrl);
  return text.split(/\s+/).some((raw) => {
    // Compatibility forms fold look-alike dots (`․`, `…`, `．`) into `.`, and
    // the ideographic dots the URL standard also reads as `.` (`。`, `｡`) are
    // mapped to it. Invisible format characters are dropped. Anything around
    // the address that isn't a letter or digit (punctuation, `*`, `_`, `~`,
    // backticks) is not part of the address it shows.
    const word = raw
      .normalize('NFKC')
      .replace(/[。｡]/g, '.')
      .replace(/\p{Cf}/gu, '')
      .replace(/^[^\p{L}\p{N}]+/u, '')
      .replace(/[^\p{L}\p{N}]+$/u, '');
    return word !== '' && namesOtherHost(word, targetHost);
  });
}

const EMPHASIS: ReadonlyArray<{
  readonly marker: string;
  readonly slack: string;
}> = [
  { marker: '**', slack: '*' },
  { marker: '__', slack: '*' },
  { marker: '~~', slack: '~' },
  { marker: '*', slack: '_' },
  { marker: '_', slack: '_' },
];

/**
 * Emphasis opening at `start`, or null. It needs word boundaries: the opener
 * follows a non-word character and precedes a non-space; the closer follows
 * a non-space and precedes a non-word character. So `snake_case_name` and
 * `2 * 3 * 4` stay text, and an unbalanced marker stays text.
 */
function readEmphasis(
  line: string,
  start: number,
  depth: number,
): { readonly end: number; readonly token: string } | null {
  if (depth >= MAX_INLINE_DEPTH) return null;
  for (const { marker, slack } of EMPHASIS) {
    if (!line.startsWith(marker, start)) continue;
    const afterOpen = start + marker.length;
    if (isWordChar(line[start - 1]) || isWhitespace(line[afterOpen])) {
      return null;
    }
    // A single marker must not be half of a double one.
    if (marker.length === 1 && line[afterOpen] === marker) return null;
    let search = afterOpen + 1;
    for (;;) {
      const close = line.indexOf(marker, search);
      if (close === -1) return null;
      const afterClose = close + marker.length;
      if (
        !isWhitespace(line[close - 1]) &&
        !isWordChar(line[afterClose]) &&
        line[afterClose] !== marker[0]
      ) {
        const inner = inlineTokens(line.slice(afterOpen, close), depth + 1)
          .map((token) => token.text)
          .join('');
        return { end: afterClose, token: `${slack}${inner}${slack}` };
      }
      search = close + 1;
    }
  }
  return null;
}

/** A code span opening at `start`, or null when its run never closes. */
function readCodeSpan(
  line: string,
  start: number,
): { readonly end: number; readonly token: string } | null {
  let runEnd = start;
  while (line[runEnd] === '`') runEnd += 1;
  const run = line.slice(start, runEnd);
  const close = line.indexOf(run, runEnd);
  if (close === -1) return null;
  const content = line.slice(runEnd, close).replaceAll('`', "'");
  if (content.trim() === '') return null;
  return {
    end: close + run.length,
    token: `\`${escapeSlackText(content)}\``,
  };
}

function inlineTokens(line: string, depth = 0): Token[] {
  const out: Token[] = [];
  let textStart = 0;
  let index = 0;
  const flush = (end: number): void => {
    textTokens(line.slice(textStart, end), out);
  };
  while (index < line.length) {
    const char = line[index];
    let read: { readonly end: number; readonly token: string } | null = null;
    if (char === '`') read = readCodeSpan(line, index);
    else if (char === '[') read = readLink(line, index);
    else if (char === '*' || char === '_' || char === '~') {
      read = readEmphasis(line, index, depth);
    }
    if (read === null) {
      // Skip a whole backtick run so an unclosed run isn't re-read per tick.
      if (char === '`') {
        while (line[index] === '`') index += 1;
      } else index += 1;
      continue;
    }
    flush(index);
    out.push({ text: read.token });
    index = read.end;
    textStart = index;
  }
  flush(line.length);
  return out;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}#{1,6}\s+(\S.*?)\s*#*\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const BULLET = /^(\s*)[-*+]\s+(\S.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(\S.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function isTableRow(line: string | undefined): boolean {
  return line !== undefined && line.trim().startsWith('|');
}

function blockTokens(source: string): Token[] {
  const lines = source.split('\n');
  const out: Token[] = [];
  const newline = (): void => {
    out.push({ text: '\n' });
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (index > 0) newline();
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? '```';
      out.push({ text: '```', fence: 'open' });
      index += 1;
      while (index < lines.length) {
        const body = lines[index] ?? '';
        if (body.trim().startsWith(marker[0]?.repeat(3) ?? '```')) break;
        newline();
        out.push({ text: escapeSlackText(body) });
        index += 1;
      }
      newline();
      out.push({ text: '```', fence: 'close' });
      index += 1;
      continue;
    }
    if (isTableRow(line) && TABLE_SEPARATOR.test(lines[index + 1] ?? '')) {
      out.push({ text: '```', fence: 'open' });
      while (isTableRow(lines[index])) {
        newline();
        out.push({ text: escapeSlackText(lines[index] ?? '') });
        index += 1;
      }
      newline();
      out.push({ text: '```', fence: 'close' });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const inner = inlineTokens(heading[1] ?? '', MAX_INLINE_DEPTH - 1)
        .map((token) => token.text)
        .join('');
      out.push({ text: `*${inner}*` });
    } else if (RULE.test(line)) {
      // A rule reads as a blank line in Slack.
    } else if (QUOTE.test(line)) {
      out.push({ text: '> ' });
      out.push(...inlineTokens(line.replace(QUOTE, '')));
    } else {
      const bullet = BULLET.exec(line);
      const ordered = bullet === null ? ORDERED.exec(line) : null;
      if (bullet !== null) {
        out.push({ text: `${bullet[1] ?? ''}• ` });
        out.push(...inlineTokens(bullet[2] ?? ''));
      } else if (ordered !== null) {
        out.push({ text: `${ordered[1] ?? ''}${ordered[2] ?? ''}. ` });
        out.push(...inlineTokens(ordered[3] ?? ''));
      } else {
        out.push(...inlineTokens(line));
      }
    }
    index += 1;
  }
  return out;
}

function joinTokens(tokens: readonly Token[]): string {
  return tokens.map((token) => token.text).join('');
}

/** Converts Markdown to escaped Slack `mrkdwn`. */
export function markdownToMrkdwn(source: string): string {
  return joinTokens(blockTokens(source.replaceAll('\r\n', '\n'))).trim();
}

// ---------------------------------------------------------------------------
// Truncation
// ---------------------------------------------------------------------------

/**
 * The UTF-16 index just past the `budget`-th code point, or null when the
 * source has no more than `budget` code points. Never inside a pair.
 */
function codePointCut(source: string, budget: number): number | null {
  let count = 0;
  let index = 0;
  for (const char of source) {
    if (count === budget) return index;
    count += 1;
    index += char.length;
  }
  return null;
}

function openFences(source: string): boolean {
  let open = false;
  for (const line of source.split('\n')) {
    if (FENCE.test(line)) open = !open;
  }
  return open;
}

/** The source cut at the last line or word break within `budget`. */
function cutSource(source: string, budget: number): string {
  const end = codePointCut(source, Math.max(0, budget));
  if (end === null) return source;
  const head = source.slice(0, end);
  const lastBreak = Math.max(
    head.lastIndexOf('\n'),
    head.lastIndexOf(' '),
    head.lastIndexOf('\t'),
  );
  const cut = lastBreak > 0 ? lastBreak : end;
  const kept = head.slice(0, cut).trimEnd();
  return openFences(kept) ? `${kept}\n\`\`\`` : kept;
}

/** Whole converted tokens up to `budget`, closing a fence left open. */
function tokenFallback(tokens: readonly Token[], budget: number): string {
  const closing = '\n```';
  let length = 0;
  let inFence = false;
  let kept = '';
  for (const token of tokens) {
    const reserve = inFence || token.fence === 'open' ? closing.length : 0;
    if (length + token.text.length + reserve > budget) break;
    kept += token.text;
    length += token.text.length;
    if (token.fence === 'open') inFence = true;
    if (token.fence === 'close') inFence = false;
  }
  return inFence ? `${kept.trimEnd()}${closing}` : kept.trimEnd();
}

export interface SlackReplyBody {
  readonly body: string;
  readonly truncated: boolean;
}

/**
 * The converted body, at most `budget` characters. The Markdown source is
 * cut first, then converted; when escaping grows it past the budget, the
 * source budget shrinks by the overage, up to three times, then whole
 * converted tokens are kept. A cut never lands inside a link, an entity, a
 * control sequence or a surrogate pair, and an open fence is closed.
 */
export function formatSlackReplyBody(
  source: string,
  budget: number = SLACK_REPLY_BODY_MAX,
): SlackReplyBody {
  const normalized = source.replaceAll('\r\n', '\n').trim();
  let sourceBudget = budget;
  let cut = cutSource(normalized, sourceBudget);
  let truncated = cut !== normalized;
  let tokens = blockTokens(cut);
  let body = joinTokens(tokens).trim();
  for (
    let round = 0;
    round < SHRINK_ROUNDS && body.length > budget;
    round += 1
  ) {
    sourceBudget -= body.length - budget;
    if (sourceBudget <= 0) break;
    cut = cutSource(normalized, sourceBudget);
    truncated = true;
    tokens = blockTokens(cut);
    body = joinTokens(tokens).trim();
  }
  if (body.length > budget) {
    truncated = true;
    body = tokenFallback(tokens, budget).trim();
  }
  return { body, truncated };
}

// ---------------------------------------------------------------------------
// Task handoff
// ---------------------------------------------------------------------------

/** The App Advisor `DispatchAction` names a transcript may carry. */
export function slackDispatchActionToolNames(
  brand: Pick<BrandCore, 'tools'>,
): ReadonlySet<string> {
  const { appAdvisor } = buildInjectedToolNamesForBrand(brand);
  return new Set([
    `${appAdvisor.claudeNamespacePrefix}DispatchAction`,
    `${appAdvisor.codexNamespacePrefix}dispatch_action`,
    // The persisted display label, when a transcript carries it.
    'DispatchAction',
  ]);
}

export interface SlackTaskHandoff {
  /** The task title, escaped and cut; null when the call named none. */
  readonly title: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A successful call's receipt, or null when the result reads otherwise. */
function receiptOf(result: unknown): Record<string, unknown> | null {
  if (!isRecord(result) || result.isError === true) return null;
  const output = jsonRecord(result.output);
  if (output === null || output.ok !== true) return null;
  return isRecord(output.result) ? output.result : null;
}

function createdTask(result: unknown): boolean {
  return receiptOf(result)?.taskCreated === true;
}

function cutTitle(title: string): string {
  const points = Array.from(title.replace(/\s+/g, ' ').trim());
  const cut =
    points.length > SLACK_REPLY_HANDOFF_TITLE_MAX
      ? `${points
          .slice(0, SLACK_REPLY_HANDOFF_TITLE_MAX - 1)
          .join('')
          .trimEnd()}…`
      : points.join('');
  return escapeSlackText(cut);
}

interface DispatchCall {
  readonly action: Record<string, unknown>;
  readonly result: unknown;
}

/**
 * The turn's `DispatchAction` calls in order, each with its result: inline,
 * or the `tool_result` paired by `toolUseId`. A call whose input can't be
 * read is skipped.
 */
function dispatchCalls(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): DispatchCall[] {
  const calls: DispatchCall[] = [];
  for (const message of reply) {
    if (message.role !== 'assistant') continue;
    const parts: readonly RemoteControlChatPart[] = message.parts ?? [];
    for (const part of parts) {
      if (part.kind !== 'tool_use' || !isRecord(part.data)) continue;
      const data = part.data;
      if (typeof data.toolName !== 'string' || !toolNames.has(data.toolName)) {
        continue;
      }
      const action = jsonRecord(data.input)?.action;
      if (!isRecord(action)) continue;
      let result: unknown = data.result;
      if (result === undefined && typeof data.toolUseId === 'string') {
        const id = data.toolUseId;
        result = reply
          .flatMap((candidate) => candidate.parts ?? [])
          .find(
            (candidate) =>
              candidate.kind === 'tool_result' &&
              isRecord(candidate.data) &&
              candidate.data.toolUseId === id,
          )?.data;
      }
      calls.push({ action, result });
    }
  }
  return calls;
}

/**
 * The last task the turn started with `DispatchAction`, or null. Total: any
 * shape it can't read (truncated input, an externalized or failed result)
 * adds nothing.
 */
export function findTaskHandoff(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): SlackTaskHandoff | null {
  let found: SlackTaskHandoff | null = null;
  for (const { action, result } of dispatchCalls(reply, toolNames)) {
    if (action.type !== 'projects.create_task' || !createdTask(result)) {
      continue;
    }
    const title =
      typeof action.title === 'string' && action.title.trim() !== ''
        ? cutTitle(action.title)
        : null;
    found = { title };
  }
  return found;
}

/** The project and bot actions whose inline watchers notify the caller. */
const WATCHED_SEND_ACTIONS: ReadonlySet<string> = new Set([
  'projects.create_task',
  'projects.create_task_chat',
  'projects.send_message',
  'bots.create_task',
  'bots.create_task_chat',
  'bots.send_message',
]);

/**
 * Whether a receipt lists a watcher this call created. A `deduplicated` one
 * already belongs to an earlier send, whose row expects its result.
 */
function createdWatcher(receipts: unknown): boolean {
  return (
    Array.isArray(receipts) &&
    receipts.some(
      (receipt) => isRecord(receipt) && receipt.disposition === 'created',
    )
  );
}

function hasWatcherReceipt(receipt: Record<string, unknown> | null): boolean {
  if (receipt === null) return false;
  if (createdWatcher(receipt.watcherReceipts)) return true;
  const input = receipt.input;
  return isRecord(input) && createdWatcher(input.watcherReceipts);
}

/**
 * Whether the turn armed a completion watcher on work it started or sent
 * with `DispatchAction`, and the call succeeded: the computer will bring the
 * result back to this tab in a later turn. Only the inline `watchers` of a
 * project or bot send count, read from the receipt's `watcherReceipts` with
 * disposition `created`, so a failed call, a watcher only asked for, or one
 * an earlier send already holds never counts.
 */
export function findArmedResultWatcher(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): boolean {
  return dispatchCalls(reply, toolNames).some(
    ({ action, result }) =>
      typeof action.type === 'string' &&
      WATCHED_SEND_ACTIONS.has(action.type) &&
      hasWatcherReceipt(receiptOf(result)),
  );
}

/**
 * Whether a final answer is the no-reply marker (CAN-7832): the whole answer,
 * trimmed, with at most one pair of surrounding backticks removed. The marker
 * inside a longer answer doesn't count.
 */
export function isSlackNoReplyAnswer(answer: string): boolean {
  const trimmed = answer.trim();
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  return unquoted === SLACK_NO_REPLY_MARKER;
}
