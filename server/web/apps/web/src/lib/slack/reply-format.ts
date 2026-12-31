import 'server-only';
import type { BrandCore } from '@canopy/protocol/brand';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  CHANNEL_HANDOFF_TITLE_MAX,
  dispatchActionToolNames,
  findTaskHandoff as findChannelTaskHandoff,
  isNoReplyAnswer,
  parseChannelUpdateAnswer,
  plainAnswer,
  type ChannelStatusKind,
  type ChannelUpdateAnswer,
} from '@/lib/messaging-channels/core/turn-reading';
import { escapeSlackText } from './dispatch-copy';

export const SLACK_REPLY_BODY_MAX = 3_500;
export const SLACK_REPLY_HANDOFF_TITLE_MAX = CHANNEL_HANDOFF_TITLE_MAX;
const SHRINK_ROUNDS = 3;
const MAX_INLINE_DEPTH = 3;

interface Token {
  readonly text: string;
  readonly fence?: 'open' | 'close';
}

function isWhitespace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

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

function slackUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  return url.href
    .replaceAll('|', '%7C')
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('&', '&amp;');
}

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

function linkHost(value: string): string | null {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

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
  const shownHost = linkHost(hasScheme ? word : `https://${word}`);
  return shownHost === null || shownHost !== targetHost;
}

function disguisesLink(text: string, rawUrl: string): boolean {
  const targetHost = linkHost(rawUrl);
  return text.split(/\s+/).some((raw) => {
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

export function markdownToMrkdwn(source: string): string {
  return joinTokens(blockTokens(source.replaceAll('\r\n', '\n'))).trim();
}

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

export {
  finalAnswerText,
  findArmedResultWatcher,
} from '@/lib/messaging-channels/core/turn-reading';

export function slackDispatchActionToolNames(
  brand: Pick<BrandCore, 'tools'>,
): ReadonlySet<string> {
  return dispatchActionToolNames(brand);
}

export interface SlackTaskHandoff {
  readonly title: string | null;
}

export function findTaskHandoff(
  reply: readonly RemoteControlChatMessage[],
  toolNames: ReadonlySet<string>,
): SlackTaskHandoff | null {
  const found = findChannelTaskHandoff(reply, toolNames);
  if (found === null) return null;
  return { title: found.title === null ? null : escapeSlackText(found.title) };
}

export function isSlackNoReplyAnswer(answer: string): boolean {
  return isNoReplyAnswer(answer);
}

export const SLACK_STATUS_LINE_MAX = 200;

export type SlackStatusKind = ChannelStatusKind;
export type SlackUpdateAnswer = ChannelUpdateAnswer;

export function parseSlackUpdateAnswer(answer: string): SlackUpdateAnswer {
  return parseChannelUpdateAnswer(answer);
}

export function plainSlackAnswer(answer: string): string | null {
  return plainAnswer(answer);
}

export function formatSlackStatusLine(line: string): string {
  return formatSlackReplyBody(
    line.replace(/\s*\n\s*/g, ' '),
    SLACK_STATUS_LINE_MAX,
  ).body.replace(/\n+/g, ' ');
}
