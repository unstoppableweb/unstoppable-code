import { TELEGRAM_MESSAGE_MAX } from './capabilities';

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeAttribute(value: string): string {
  return escapeTelegramHtml(value).replaceAll('"', '&quot;');
}

const LINK_URL_MAX = 1_000;

const MAX_INLINE_DEPTH = 3;

function safeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'https:' || url.protocol === 'http:'
    ? url.toString()
    : null;
}

function hostOf(value: string): string | null {
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname
      .toLowerCase()
      .replace(/^www\./, '');
  } catch {
    return null;
  }
}

function disguisesLink(text: string, url: string): boolean {
  const target = hostOf(url);
  for (const word of text.split(/\s+/)) {
    if (!/[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(word)) continue;
    const named = hostOf(word.replace(/[),.;:!?]+$/, ''));
    if (named !== null && named !== target) return true;
  }
  return false;
}

const EMPHASIS: ReadonlyArray<{
  readonly marker: string;
  readonly tag: string;
}> = [
  { marker: '**', tag: 'b' },
  { marker: '__', tag: 'b' },
  { marker: '~~', tag: 's' },
  { marker: '*', tag: 'i' },
  { marker: '_', tag: 'i' },
];

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

function inline(line: string, depth = 0): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const char = line[i];
    if (char === '`') {
      const end = line.indexOf('`', i + 1);
      if (end > i + 1) {
        out += `<code>${escapeTelegramHtml(line.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    }
    if (char === '[') {
      const close = line.indexOf('](', i + 1);
      const end = close < 0 ? -1 : line.indexOf(')', close + 2);
      if (close > i && end > close) {
        const text = line.slice(i + 1, close);
        const url = safeUrl(line.slice(close + 2, end).trim());
        if (
          url !== null &&
          text !== '' &&
          url.length <= LINK_URL_MAX &&
          !disguisesLink(text, url)
        ) {
          out += `<a href="${escapeAttribute(url)}">${inline(text, depth + 1)}</a>`;
        } else if (url !== null) {
          out += escapeTelegramHtml(url);
        } else {
          out += escapeTelegramHtml(line.slice(i, end + 1));
        }
        i = end + 1;
        continue;
      }
    }
    if (depth < MAX_INLINE_DEPTH) {
      const emphasis = EMPHASIS.find(({ marker }) =>
        line.startsWith(marker, i),
      );
      if (emphasis !== undefined) {
        const { marker, tag } = emphasis;
        const start = i + marker.length;
        const end = line.indexOf(marker, start + 1);
        const intraword =
          marker.startsWith('_') &&
          (isWordChar(line[i - 1]) || isWordChar(line[end + marker.length]));
        if (
          end > start &&
          line[start] !== ' ' &&
          line[end - 1] !== ' ' &&
          !intraword
        ) {
          out += `<${tag}>${inline(line.slice(start, end), depth + 1)}</${tag}>`;
          i = end + marker.length;
          continue;
        }
      }
    }
    out += escapeTelegramHtml(char ?? '');
    i += 1;
  }
  return out;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)/;
const HEADING = /^\s{0,3}#{1,6}\s+(\S.*?)\s*#*\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const BULLET = /^(\s*)[-*+]\s+(\S.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(\S.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

export function markdownToTelegramHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? '```';
      const language = fence[2] ?? '';
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(marker)) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      i += 1;
      const code = escapeTelegramHtml(body.join('\n'));
      out.push(
        language === ''
          ? `<pre>${code}</pre>`
          : `<pre><code class="language-${language}">${code}</code></pre>`,
      );
      continue;
    }
    if (TABLE_ROW.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i] ?? '')) {
        rows.push(lines[i] ?? '');
        i += 1;
      }
      out.push(`<pre>${escapeTelegramHtml(rows.join('\n'))}</pre>`);
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      let match = QUOTE.exec(line);
      while (match !== null) {
        quoted.push(inline(match[1] ?? ''));
        i += 1;
        match = i < lines.length ? QUOTE.exec(lines[i] ?? '') : null;
      }
      out.push(`<blockquote>${quoted.join('\n')}</blockquote>`);
      continue;
    }
    const heading = HEADING.exec(line);
    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (RULE.test(line)) out.push('———');
    else if (heading !== null) out.push(`<b>${inline(heading[1] ?? '')}</b>`);
    else if (bullet !== null)
      out.push(`${bullet[1] ?? ''}• ${inline(bullet[2] ?? '')}`);
    else if (ordered !== null)
      out.push(
        `${ordered[1] ?? ''}${ordered[2] ?? ''}. ${inline(ordered[3] ?? '')}`,
      );
    else out.push(inline(line));
    i += 1;
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function telegramHtmlTextLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot);/g, '_')
    .length;
}

type HtmlToken =
  | { readonly kind: 'open'; readonly name: string; readonly raw: string }
  | { readonly kind: 'close'; readonly name: string; readonly raw: string }
  | { readonly kind: 'text'; readonly raw: string };

function tokenize(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const pattern = /<(\/?)([a-z-]+)[^>]*>|&(?:amp|lt|gt|quot);|[^<&]+|[<&]/g;
  for (const match of html.matchAll(pattern)) {
    const raw = match[0];
    const name = match[2];
    if (name === undefined) tokens.push({ kind: 'text', raw });
    else if (match[1] === '/') tokens.push({ kind: 'close', name, raw });
    else tokens.push({ kind: 'open', name, raw });
  }
  return tokens;
}

export function splitTelegramHtml(
  html: string,
  max: number = TELEGRAM_MESSAGE_MAX,
): string[] {
  if (html.length <= max) return html === '' ? [] : [html];
  const parts: string[] = [];
  const tokens = tokenize(html);
  let open: { readonly name: string; readonly raw: string }[] = [];
  let current = '';
  const closing = (): string =>
    open
      .slice()
      .reverse()
      .map((tag) => `</${tag.name}>`)
      .join('');
  const reopening = (): string => open.map((tag) => tag.raw).join('');
  const budget = (): number => max - closing().length;

  const flush = (): void => {
    const body = current.replace(/\s+$/, '');
    if (body.replace(/<[^>]*>/g, '').trim() !== '')
      parts.push(body + closing());
    current = reopening();
  };

  const dropped: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'open') {
      if (token.raw.length + token.name.length + 3 > max / 4) {
        dropped.push(token.name);
        continue;
      }
      if (current.length + token.raw.length > budget() - 1) flush();
      current += token.raw;
      open = [...open, { name: token.name, raw: token.raw }];
      continue;
    }
    if (token.kind === 'close') {
      const at = open.map((tag) => tag.name).lastIndexOf(token.name);
      if (at >= 0) {
        current += token.raw;
        open = [...open.slice(0, at), ...open.slice(at + 1)];
      } else {
        const skipped = dropped.lastIndexOf(token.name);
        if (skipped >= 0) dropped.splice(skipped, 1);
      }
      continue;
    }
    let text = token.raw;
    while (current.length + text.length > budget()) {
      const room = budget() - current.length;
      if (text.startsWith('&') || room <= 0) {
        flush();
        if (current.length + Math.min(text.length, 8) > budget()) {
          open = [];
          current = '';
        }
        continue;
      }
      const window = text.slice(0, room);
      let cut = window.lastIndexOf('\n');
      if (cut <= 0) cut = window.lastIndexOf(' ');
      if (cut <= 0) cut = room;
      current += text.slice(0, cut);
      text = text.slice(cut).replace(/^[ \n]/, '');
      flush();
    }
    current += text;
  }
  flush();
  return parts;
}
