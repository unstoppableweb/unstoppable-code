/**
 * A reply's text as read aloud (CAN-8467): Markdown becomes the sentences a
 * listener needs, one short utterance at a time. Code blocks and tables are
 * replaced by a short spoken note, links by their text (a bare address by
 * "a link"), and formatting marks are dropped. Code names, acronyms and
 * versions are respelled as words a listener understands, and a file path is
 * read by its file name. The prose is never summarized, so every word of it
 * is read.
 */

import { speakTerms } from './spoken-terms';

/** Said in place of a fenced or indented code block. */
export const SPOKEN_CODE_NOTE = 'Code skipped.';
/** Said in place of a table. */
export const SPOKEN_TABLE_NOTE = 'Table skipped.';
/** Said in place of a web address. */
export const SPOKEN_LINK_NOTE = 'a link';
/** Said in place of an image. */
export const SPOKEN_IMAGE_NOTE = 'an image';
/** Said after the last sentence when a reply is longer than one session. */
export const SPOKEN_TRUNCATED_NOTE = 'The rest of the reply is skipped.';
/**
 * Said after a message's last sentence when a reading of several messages
 * shortens it, so the messages after it still get their turn.
 */
export const SPOKEN_MESSAGE_TRUNCATED_NOTE =
  'The rest of this message is skipped.';

/**
 * The longest utterance handed to the speech engine, in characters. Kokoro
 * reads about 500 phonemes at once; shorter utterances keep every word
 * inside that and start sooner.
 */
export const SPOKEN_UTTERANCE_MAX = 220;
/** The most utterances one reply is read in. */
export const SPOKEN_UTTERANCES_MAX = 400;
/**
 * The most characters of agent-sent text one reading parses, shared fairly
 * among its messages. Another agent controls this text, and parsing cost
 * grows faster than its length on malformed Markdown, so each message is cut
 * to its share before parsing. About 20 minutes of speech.
 */
export const SPOKEN_PARTS_CHARS_MAX = 24_000;
/**
 * An utterance shorter than this, in characters, is joined to a neighbor.
 * Kokoro reads a phrase of a few words weakly and pads every utterance
 * with its own pause, so "Got it." alone sounds clipped. Voice mode's
 * `PhraseChunker` (`@canopy/core-runtime/voice`) uses the same threshold.
 */
export const SPOKEN_JOIN_BELOW = 80;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
// Inside a list item, a fence may sit under the item's text at any indent.
const LIST_FENCE = /^\s*(`{3,}|~{3,})/;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()]+[^\s<>().,;:!?'"]/gi;
const LINK_TEXT_IS_URL = /^\s*(?:https?:\/\/|www\.)\S+\s*$/i;
const SENTENCE_BEFORE = /[.!?…]["')\]]*\s+$/;
const ABBREVIATIONS =
  /\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|approx|incl)\.$/i;

/** Spoken text for one line of prose: links, images and marks resolved. */
function speakInline(line: string): string {
  const marked = line
    // Images, then links: the text a reader sees.
    .replace(
      /!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g,
      (_match, alt: string) => (alt.trim() ? alt.trim() : SPOKEN_IMAGE_NOTE),
    )
    .replace(
      /\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g,
      (_match, text: string) =>
        LINK_TEXT_IS_URL.test(text) ? SPOKEN_LINK_NOTE : text,
    )
    .replace(/<(https?:\/\/[^>]+)>/g, SPOKEN_LINK_NOTE)
    .replace(URL, SPOKEN_LINK_NOTE)
    // Straight quotes: the voices miss "I’d" and "it’s".
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    // Inline code reads as its words.
    .replace(/`+([^`]*)`+/g, spokenCode)
    // HTML tags and emphasis marks.
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    // Dashes read as pauses; a dash between numbers is a range.
    .replace(/(\d)\s*–\s*(?=\d)/g, '$1 to ')
    .replace(/\s*[—–]\s*/g, ', ');
  return (
    speakTerms(marked, false)
      // An aside in parentheses reads as a pause.
      .replace(/\s\(([^()]*)\)/g, ', $1,')
      .replace(/,(?:\s*,)+/g, ',')
      .replace(/,+(?=\s*[.!?:;])/g, '')
      .replace(/([.!?])\s*,+/g, '$1')
      .replace(/^\s*,+|,\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * An inline code span as words. A capital that starts a sentence stays a
 * capital, since that is how the sentence break is found.
 */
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

/** Ends `text` with a full stop unless it already ends a sentence. */
function closed(text: string): string {
  return /[.!?…:;]["')\]]*$/.test(text) ? text : `${text}.`;
}

/** Block-level pieces of the reply, each a paragraph or a spoken note. */
function blocks(markdown: string): string[] {
  const out: string[] = [];
  let paragraph: string[] = [];
  let fence: string | null = null;
  let fenceInList = false;
  let table = false;
  // Inside a list, indented lines are nested items or continuations, which
  // are prose, never an indented code block.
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
      // A closing fence is the fence characters alone: an info string means
      // the line is still code.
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
      // An indented fence belongs to the list item, and the list goes on
      // after it; a fence at the margin ends the list.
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
    // Headings, list items and quotes each read as their own sentence.
    const item = /^(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)(.*)$/.exec(line);
    if (item) {
      flush();
      inList = /^([-*+]|\d+[.)])\s/.test(item[1] ?? '');
      const text = speakInline((item[2] ?? '').replace(/^\[[ xX]\]\s+/, ''));
      if (text) out.push(closed(text));
      continue;
    }
    // A paragraph at the margin ends the list; an indented one continues it.
    if (!/^\s/.test(raw)) inList = false;
    paragraph.push(line);
  }
  flush();
  return out;
}

/** Splits a paragraph into sentences, keeping abbreviations whole. */
function sentences(paragraph: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const boundary = /[.!?…]+["')\]]*\s+(?=["'([]?[A-Z0-9])/g;
  for (let match = boundary.exec(paragraph); match; ) {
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

/** Breaks a long sentence at clause marks, then at spaces. */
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
  // A single word longer than the limit is cut, never dropped.
  return out.flatMap((piece) => {
    const pieces: string[] = [];
    for (let i = 0; i < piece.length; i += SPOKEN_UTTERANCE_MAX)
      pieces.push(piece.slice(i, i + SPOKEN_UTTERANCE_MAX));
    return pieces;
  });
}

/**
 * The utterances a reply is read in, in order, each at most
 * {@link SPOKEN_UTTERANCE_MAX} characters. Empty when the reply has nothing
 * to say. A reply longer than {@link SPOKEN_UTTERANCES_MAX} utterances ends
 * with {@link SPOKEN_TRUNCATED_NOTE}.
 */
export function toSpokenUtterances(markdown: string): string[] {
  const all = blocks(markdown).flatMap((block) =>
    sentences(block).flatMap(utterances),
  );
  if (all.length <= SPOKEN_UTTERANCES_MAX) return all;
  return [...all.slice(0, SPOKEN_UTTERANCES_MAX - 1), SPOKEN_TRUNCATED_NOTE];
}

/**
 * {@link toSpokenUtterances} for agent-sent messages read one after another,
 * in one session. Each message is cut to its fair share of
 * {@link SPOKEN_PARTS_CHARS_MAX} characters and parsed on its own, so a code
 * fence one leaves open never reaches the next. When they need more than
 * {@link SPOKEN_UTTERANCES_MAX} utterances, that limit is shared fairly too.
 * A message that fits its shares is read whole; a longer one ends with
 * {@link SPOKEN_MESSAGE_TRUNCATED_NOTE}, which a cut message keeps even when
 * nothing before it is speakable. A late message is never dropped for an
 * earlier long one.
 */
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
    // A cut message always says so, even when what is left of it has
    // nothing to say, so a reading of it is never silent. The note counts
    // against the message's utterance share like any other utterance.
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

/**
 * Splits `total` among `needs`: each need gets at most what it asks for and
 * no other need gets more than it unless it asked for less (max-min
 * fairness). Returns the shares in the order of `needs`.
 */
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

/**
 * `utterances` with short ones joined to a neighbor, each at most
 * {@link SPOKEN_UTTERANCE_MAX} characters. Two neighbors join when either is
 * shorter than {@link SPOKEN_JOIN_BELOW} and the first ends a sentence, so a
 * piece of a long sentence or a line with no full stop is never run into the
 * next. Every word stays, in order.
 */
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
