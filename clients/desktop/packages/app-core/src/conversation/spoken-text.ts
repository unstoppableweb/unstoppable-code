import { speakTerms } from './spoken-terms';

export const SPOKEN_CODE_NOTE = 'Code skipped.';
export const SPOKEN_TABLE_NOTE = 'Table skipped.';
export const SPOKEN_LINK_NOTE = 'a link';
export const SPOKEN_IMAGE_NOTE = 'an image';
export const SPOKEN_TRUNCATED_NOTE = 'The rest of the reply is skipped.';
export const SPOKEN_MESSAGE_TRUNCATED_NOTE =
  'The rest of this message is skipped.';

export const SPOKEN_UTTERANCE_MAX = 220;
export const SPOKEN_UTTERANCES_MAX = 400;
export const SPOKEN_PARTS_CHARS_MAX = 24_000;
export const SPOKEN_JOIN_BELOW = 80;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const LIST_FENCE = /^\s*(`{3,}|~{3,})/;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()]+[^\s<>().,;:!?'"]/gi;
const LINK_TEXT_IS_URL = /^\s*(?:https?:\/\/|www\.)\S+\s*$/i;
const SENTENCE_BEFORE = /[.!?…]["')\]]*\s+$/;
const ABBREVIATIONS =
  /\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|approx|incl)\.$/i;

function speakInline(line: string): string {
  const marked = line
    .replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, (_match, alt: string) =>
      alt.trim() ? alt.trim() : SPOKEN_IMAGE_NOTE,
    )
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, (_match, text: string) =>
      LINK_TEXT_IS_URL.test(text) ? SPOKEN_LINK_NOTE : text,
    )
    .replace(/<(https?:\/\/[^>]+)>/g, SPOKEN_LINK_NOTE)
    .replace(URL, SPOKEN_LINK_NOTE)
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/`+([^`]*)`+/g, spokenCode)
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/(\d)\s*–\s*(?=\d)/g, '$1 to ')
    .replace(/\s*[—–]\s*/g, ', ');
  return speakTerms(marked, false)
    .replace(/\s\(([^()]*)\)/g, ', $1,')
    .replace(/,(?:\s*,)+/g, ',')
    .replace(/,+(?=\s*[.!?:;])/g, '')
    .replace(/([.!?])\s*,+/g, '$1')
    .replace(/^\s*,+|,\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function spokenCode(
  _match: string,
  code: string,
  offset: number,
  whole: string,
): string {
  const spoken = speakTerms(code, true);
  return SENTENCE_BEFORE.test(whole.slice(0, offset)) &&
    /^[^A-Za-z]*[A-Z]/.test(code) &&
    /^[^A-Za-z]*[a-z]/.test(spoken)
    ? spoken.replace(/[a-z]/, (c) => c.toUpperCase())
    : spoken;
}

function closed(text: string): string {
  return /[.!?…:;]["')\]]*$/.test(text) ? text : `${text}.`;
}

function blocks(markdown: string): string[] {
  const out: string[] = [];
  let paragraph: string[] = [];
  let fence: string | null = null;
  let fenceInList = false;
  let table = false;
  let inList = false;
  const flush = (): void => {
    const text = speakInline(paragraph.join(' '));
    if (text) out.push(text);
    paragraph = [];
  };
  const note = (text: string): void => {
    flush();
    if (out[out.length - 1] !== text) out.push(text);
  };
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence !== null) {
      const close = (
        fenceInList ? /^\s*(`{3,}|~{3,})\s*$/ : /^\s{0,3}(`{3,}|~{3,})\s*$/
      ).exec(raw)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length)
        fence = null;
      continue;
    }
    const open = (inList ? LIST_FENCE : FENCE).exec(raw)?.[1];
    if (open) {
      fence = open;
      inList = inList && /^\s/.test(raw);
      fenceInList = inList;
      note(SPOKEN_CODE_NOTE);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      if (!table) note(SPOKEN_TABLE_NOTE);
      table = true;
      continue;
    }
    table = false;
    if (!inList && /^( {4}|\t)\S/.test(raw) && paragraph.length === 0) {
      note(SPOKEN_CODE_NOTE);
      continue;
    }
    const line = raw.trim();
    if (!line || /^([-*_])(\s*\1){2,}$/.test(line)) {
      flush();
      continue;
    }
    const item = /^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)(.*)$/.exec(line);
    if (item) {
      flush();
      inList = /^([-*+]|\d+[.)])\s/.test(item[1] ?? '');
      const text = speakInline((item[2] ?? '').replace(/^\[[ xX]\]\s+/, ''));
      if (text) out.push(closed(text));
      continue;
    }
    if (!/^\s/.test(raw)) inList = false;
    paragraph.push(line);
  }
  flush();
  return out;
}

function sentences(paragraph: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const boundary = /[.!?…]+["')\]]*\s+(?=["'([]?[A-Z0-9])/g;
  for (let match = boundary.exec(paragraph); match;) {
    const end = match.index + match[0].length;
    const candidate = paragraph.slice(start, end).trim();
    if (!ABBREVIATIONS.test(candidate)) {
      parts.push(candidate);
      start = end;
    }
    match = boundary.exec(paragraph);
  }
  const rest = paragraph.slice(start).trim();
  if (rest) parts.push(rest);
  return parts;
}

function utterances(sentence: string): string[] {
  if (sentence.length <= SPOKEN_UTTERANCE_MAX) return [sentence];
  const out: string[] = [];
  let current = '';
  for (const clause of sentence.split(/(?<=[,;:—–])\s+/)) {
    for (const word of clause.split(/\s+/)) {
      const next = current ? `${current} ${word}` : word;
      if (next.length > SPOKEN_UTTERANCE_MAX && current) {
        out.push(current);
        current = word;
      } else {
        current = next;
      }
    }
    if (current.length > SPOKEN_UTTERANCE_MAX * 0.6) {
      out.push(current);
      current = '';
    }
  }
  if (current) out.push(current);
  return out.flatMap((piece) => {
    const pieces: string[] = [];
    for (let i = 0; i < piece.length; i += SPOKEN_UTTERANCE_MAX)
      pieces.push(piece.slice(i, i + SPOKEN_UTTERANCE_MAX));
    return pieces;
  });
}

export function toSpokenUtterances(markdown: string): string[] {
  const all = blocks(markdown).flatMap((block) =>
    sentences(block).flatMap(utterances),
  );
  if (all.length <= SPOKEN_UTTERANCES_MAX) return all;
  return [...all.slice(0, SPOKEN_UTTERANCES_MAX - 1), SPOKEN_TRUNCATED_NOTE];
}

export function toSpokenUtterancesOfParts(parts: readonly string[]): string[] {
  const chars = fairShares(
    parts.map((part) => part.length),
    SPOKEN_PARTS_CHARS_MAX,
  );
  const spoken = parts.flatMap((part, index) => {
    const limit = chars[index] ?? 0;
    const cut = part.length > limit;
    const all = blocks(cut ? part.slice(0, limit) : part).flatMap((block) =>
      sentences(block).flatMap(utterances),
    );
    if (cut) return [[...all, SPOKEN_MESSAGE_TRUNCATED_NOTE]];
    return all.length === 0 ? [] : [all];
  });
  const budgets = fairShares(
    spoken.map((all) => all.length),
    SPOKEN_UTTERANCES_MAX,
  );
  return spoken.flatMap((all, index) => {
    const budget = budgets[index] ?? 0;
    if (all.length <= budget) return all;
    if (budget === 0) return [];
    return [...all.slice(0, budget - 1), SPOKEN_MESSAGE_TRUNCATED_NOTE];
  });
}

function fairShares(needs: readonly number[], total: number): number[] {
  const shares = needs.map(() => 0);
  const order = needs
    .map((need, index) => ({ need, index }))
    .sort((a, b) => a.need - b.need);
  let left = total;
  order.forEach(({ need, index }, position) => {
    const share = Math.min(need, Math.floor(left / (order.length - position)));
    shares[index] = share;
    left -= share;
  });
  return shares;
}

export function joinShortUtterances(utterances: readonly string[]): string[] {
  const out: string[] = [];
  for (const utterance of utterances) {
    const last = out[out.length - 1];
    if (
      last !== undefined &&
      (last.length < SPOKEN_JOIN_BELOW ||
        utterance.length < SPOKEN_JOIN_BELOW) &&
      /[.!?…]["')\]]*$/.test(last) &&
      last.length + 1 + utterance.length <= SPOKEN_UTTERANCE_MAX
    )
      out[out.length - 1] = `${last} ${utterance}`;
    else out.push(utterance);
  }
  return out;
}
