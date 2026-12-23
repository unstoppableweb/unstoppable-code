/**
 * Removes the key a daemon gateway route presented from what the gateway
 * answers, before a child sees it: a gateway may echo the key in an error,
 * a stream's error event or a header. Streams stay streamed: only bytes that
 * could still begin the key, or an escape the next chunk ends, are held for
 * it.
 *
 * The key is replaced in place only where `[redacted]` is valid text: a
 * match through UTF-8 forms alone (raw, JSON-escaped, percent or form
 * encoded) in a UTF-8 or single-byte reply, by every charset it names (UTF-8
 * when none) and its byte-order mark. A replacement never splits a
 * character, or leaves part of a JSON or percent escape on either side of
 * it, so a JSON reply stays JSON. Any other match (a UTF-16 form, or a reply
 * in UTF-16 or another charset) withholds the reply.
 *
 * Matching runs on the daemon's shared thread, so each scan has a work
 * budget linear in its bytes, a large chunk is scanned a slice at a time, as
 * smaller chunks would arrive, and held bytes are rescanned only once enough
 * follow them. A scan over budget answers as a key too short to replace, and
 * the reply is withheld.
 */

/** Like the Bob adapter's redaction: a shorter key can't be replaced safely. */
const MIN_SCRUBBED_KEY_LENGTH = 8;
const SCRUBBED_KEY = Buffer.from('[redacted]');

/** One way to write a key character: each position lists the bytes it may be. */
type Encoding = readonly (readonly number[])[];

const NO_MATCH = -1;
/** The buffer ended before the key could; more bytes may complete it. */
const PARTIAL = -2;
/** The scan ran out of budget: whether the key is there is unknown. */
const UNKNOWN = -3;

/**
 * Key characters matched per new byte. A reply costs about one more than the
 * longest run of the key's start it repeats (base64 of zeros, `AAAA`, costs 3
 * against a key starting `AA`); one against a key that overlaps itself, its
 * length.
 */
const FRAMES_PER_BYTE = 8;
/** Rescanning held bytes walks the partial match they hold again. */
const FRAMES_PER_HELD_BYTE = 2;
const MIN_FRAMES = 1024;
/**
 * A scan is the held bytes and one slice, so its stall and memo stay bounded
 * however large a chunk (a translated Bob reply arrives whole).
 */
const SLICE_BYTES = 16 * 1024;

const byte = (text: string): number => text.charCodeAt(0);

/** A hex digit in either case. */
function hexDigit(value: number): number[] {
  const digit = value.toString(16);
  return [...new Set([byte(digit), byte(digit.toUpperCase())])];
}

const JSON_SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  '\b': 'b',
  '\f': 'f',
  '\n': 'n',
  '\r': 'r',
  '\t': 't',
};

/** A UTF-16 code unit's two bytes, in one byte order. */
type ByteOrder = (low: readonly number[], high: readonly number[]) => Encoding;
const BYTE_ORDERS: readonly ByteOrder[] = [
  (low, high) => [low, high],
  (low, high) => [high, low],
];

/** One character's forms: in UTF-8, where `[redacted]` can replace them, and the others. */
interface CharacterForms {
  readonly narrow: readonly Encoding[];
  readonly wide: readonly Encoding[];
}

/**
 * Every way one character can appear in a gateway's text: as itself, any
 * JSON string escape of it, or percent-encoded, hex in either case, or as
 * form encoding writes a space, `+`; each in UTF-8 or in UTF-16 of either
 * byte order, which a reply's charset may name.
 */
function characterEncodings(character: string): CharacterForms {
  const utf8 = [...Buffer.from(character, 'utf8')];
  const units = Array.from({ length: character.length }, (_, unit) =>
    character.charCodeAt(unit),
  );
  // ASCII text, so in UTF-16 each byte is a code unit's low byte.
  const escapes: Encoding[] = [
    utf8.flatMap((value) => [
      [byte('%')],
      hexDigit(value >> 4),
      hexDigit(value & 0xf),
    ]),
    units.flatMap((unit) => [
      [byte('\\')],
      [byte('u')],
      ...[12, 8, 4, 0].map((shift) => hexDigit((unit >> shift) & 0xf)),
    ]),
  ];
  const short = JSON_SHORT_ESCAPES[character];
  if (short !== undefined) escapes.push([[byte('\\')], [byte(short)]]);
  if (character === ' ') escapes.push([[byte('+')]]);
  return {
    narrow: [utf8.map((value) => [value]), ...escapes],
    wide: BYTE_ORDERS.flatMap((order) => [
      units.flatMap((unit) => order([unit & 0xff], [unit >> 8])),
      ...escapes.map((escape) => escape.flatMap((text) => order(text, [0]))),
    ]),
  };
}

const BACKSLASH = byte('\\');
const UNICODE_ESCAPE_LETTER = byte('u');
/** `\uXXXX`: the longest JSON escape. */
const UNICODE_ESCAPE_BYTES = 6;
const PERCENT = byte('%');
const HEX_DIGITS = new Set(Buffer.from('0123456789abcdefABCDEF'));

/**
 * UTF-8 and WHATWG's single-byte encodings: every byte a replacement can
 * start or end at is a character boundary. Not EUC: a key's non-ASCII bytes
 * can start inside one of its characters.
 */
const MARKER_ENCODING =
  /^(?:utf-8|windows-\d+|iso-8859-\d+(?:-i)?|koi8-[ru]|ibm866|macintosh|x-mac-cyrillic|x-user-defined)$/;
/** A UTF-32BE, then a UTF-16 (or UTF-32LE) body's byte-order mark. */
const WIDE_BYTE_ORDER_MARKS = [
  [0x00, 0x00, 0xfe, 0xff],
  [0xff, 0xfe],
  [0xfe, 0xff],
].map((mark) => Buffer.from(mark));

/** Whether `[redacted]` is valid text in a reply of this content type. */
function marksInPlace(contentType: string | null | undefined): boolean {
  // Every charset it names, even inside another parameter's quotes, so no
  // child's parser reads one this didn't.
  for (const [, label = ''] of (contentType ?? '').matchAll(
    /charset\s*=\s*"?([^";\s]*)/gi,
  )) {
    try {
      if (!MARKER_ENCODING.test(new TextDecoder(label).encoding)) return false;
    } catch {
      // A charset this runtime can't name (UTF-32 among them).
      return false;
    }
  }
  return true;
}

export interface PresentedKeyScrubber {
  /** Whether a header value holds the key in any form. */
  holds(value: string): boolean;
  /**
   * This chunk's bytes that can no longer begin the key, with the key
   * replaced, a slice of the chunk per step so a caller can yield the event
   * loop between steps: each step but the last yields its slice's bytes, and
   * the last returns them, or `null` once the key is found but too short to
   * replace safely.
   */
  push(chunk: Uint8Array): Generator<Buffer, Buffer | null>;
  /** The bytes still held, as {@link push}'s last step. */
  end(): Buffer | null;
}

export function presentedKeyScrubber(
  key: string,
  /** The reply's, for its charset; headers are dropped, never replaced in. */
  contentType?: string | null,
): PresentedKeyScrubber {
  const forms = Array.from(key, characterEncodings);
  const narrowCharacters = forms.map((form) => form.narrow);
  const characters = forms.map((form) => [...form.narrow, ...form.wide]);
  const startsKey = new Set(
    characters[0]?.flatMap((encoding) => encoding[0] ?? []) ?? [],
  );
  // The bytes that may follow a start byte, so a NUL (a UTF-16 start) in
  // binary or wide text is passed over as cheaply as any other byte. A start
  // one encoding ends at once may be followed by anything: it has no entry.
  const startFollows = new Map<number, Set<number>>();
  const startsAlone = new Set<number>();
  for (const [first = [], second] of characters[0] ?? [])
    for (const value of first) {
      if (second === undefined) startsAlone.add(value);
      else
        startFollows.set(
          value,
          new Set([...(startFollows.get(value) ?? []), ...second]),
        );
    }
  for (const value of startsAlone) startFollows.delete(value);
  const replaceable = key.length >= MIN_SCRUBBED_KEY_LENGTH;
  const charsetMarks = marksInPlace(contentType);
  /** The body's first bytes, for its byte-order mark. */
  let lead: Buffer = Buffer.alloc(0);

  /** One search's characters, memoized states and the work it may still do. */
  interface Search {
    readonly characters: readonly (readonly Encoding[])[];
    readonly memo: Map<number, number>;
    frames: number;
  }
  /** Any form finds the key; a match is replaced through UTF-8 forms only. */
  interface Scan {
    readonly any: Search;
    readonly narrow: Search;
  }
  const scanOf = (bytes: Buffer, heldLength = 0): Scan => {
    const frames =
      MIN_FRAMES +
      FRAMES_PER_HELD_BYTE * heldLength +
      FRAMES_PER_BYTE * (bytes.length - heldLength);
    return {
      any: { characters, memo: new Map(), frames },
      narrow: { characters: narrowCharacters, memo: new Map(), frames },
    };
  };

  /** Where one encoding ends at `at`, or why it can't. */
  const fit = (bytes: Buffer, at: number, encoding: Encoding): number => {
    let position = at;
    for (const allowed of encoding) {
      if (position === bytes.length) return PARTIAL;
      const value = bytes[position];
      if (value === undefined || !allowed.includes(value)) return NO_MATCH;
      position += 1;
    }
    return position;
  };

  /** A character being matched: its next encoding to try, and its answer so far. */
  interface Frame {
    readonly index: number;
    readonly at: number;
    readonly state: number;
    next: number;
    result: number;
  }

  // Depth-first over each character's encodings, on an explicit stack: a
  // key may be as long as the save schema allows. Every state's answer is
  // memoized for the whole buffer, whatever the start: without it a key with
  // shared encoding prefixes (such as `\` and `\\`) is exponential.
  const matchFrom = (bytes: Buffer, start: number, search: Search): number => {
    const { memo, characters: table } = search;
    const stack: Frame[] = [];
    /** A state's answer, or null once it is pushed to be matched. */
    const enter = (index: number, at: number): number | null => {
      if (index === table.length) return at;
      const state = index * (bytes.length + 1) + at;
      const known = memo.get(state);
      if (known !== undefined) return known;
      // Each frame tries a handful of encodings: frames are the scan's work.
      search.frames -= 1;
      if (search.frames < 0) return UNKNOWN;
      stack.push({ index, at, state, next: 0, result: NO_MATCH });
      return null;
    };
    // The answer of the frame last finished, for the frame below it.
    let answer = enter(0, start);
    for (;;) {
      if (answer === UNKNOWN) return UNKNOWN;
      const frame = stack[stack.length - 1];
      if (frame === undefined) return answer ?? NO_MATCH;
      if (answer !== null) {
        if (answer === PARTIAL) frame.result = PARTIAL;
        if (answer >= 0) frame.result = answer;
        answer = null;
      }
      const encoding =
        frame.result >= 0 ? undefined : table[frame.index]?.[frame.next];
      if (encoding === undefined) {
        memo.set(frame.state, frame.result);
        stack.pop();
        answer = frame.result;
        continue;
      }
      frame.next += 1;
      const end = fit(bytes, frame.at, encoding);
      if (end === PARTIAL) frame.result = PARTIAL;
      else if (end !== NO_MATCH) answer = enter(frame.index + 1, end);
    }
  };

  /**
   * The key's first match at or after `from`, where a partial one starts, or
   * where the scan's budget ran out.
   */
  const find = (
    bytes: Buffer,
    from: number,
    scan: Scan,
  ): { readonly start: number; readonly end: number } | null => {
    for (let start = from; start < bytes.length; start += 1) {
      const value = bytes[start];
      if (value === undefined || !startsKey.has(value)) continue;
      const follower = bytes[start + 1];
      if (
        follower !== undefined &&
        startFollows.get(value)?.has(follower) === false
      )
        continue;
      const end = matchFrom(bytes, start, scan.any);
      if (end !== NO_MATCH) return { start, end };
    }
    return null;
  };

  /**
   * Where a replacement ending at `end` may end: never between the two bytes
   * of a `\` escape, which would leave the escape's second byte escaping what
   * follows it. Pairs are counted from `from`, where the last replacement or
   * the scan left them whole. A non-ASCII byte escapes nothing and may begin
   * a character, so it is left whole.
   */
  const pairedEnd = (
    bytes: Buffer,
    from: number,
    end: number,
    final: boolean,
  ): number => {
    let run = 0;
    while (end - run > from && bytes[end - run - 1] === BACKSLASH) run += 1;
    if (run % 2 === 0) return end;
    const escaped = bytes[end];
    if (escaped !== undefined) return escaped < 0x80 ? end + 1 : end;
    return final ? end : PARTIAL;
  };

  /**
   * Where a replacement, or the bytes held, starting at `at` may start: at
   * the `%` of a percent escape or the backslash of a `\` escape `at` is
   * inside, so no escape is left without the letter or digits it needs. No
   * escape spans `from`, where the last replacement or the scan left them
   * whole; a scan ends before an escape it can't finish for the same reason.
   */
  const escapeStart = (bytes: Buffer, from: number, inside: number): number => {
    const at =
      inside - 1 >= from && bytes[inside - 1] === PERCENT
        ? inside - 1
        : inside - 2 >= from &&
            bytes[inside - 2] === PERCENT &&
            HEX_DIGITS.has(bytes[inside - 1] ?? NO_MATCH)
          ? inside - 2
          : inside;
    for (let p = at - 1; p >= from && at - p < UNICODE_ESCAPE_BYTES; p -= 1) {
      if (bytes[p] !== BACKSLASH) continue;
      let run = 1;
      while (p - run >= from && bytes[p - run] === BACKSLASH) run += 1;
      // `p` ends an escaped backslash: what follows it is in no escape.
      if (run % 2 === 0) return at;
      return p === at - 1 || bytes[p + 1] === UNICODE_ESCAPE_LETTER ? p : at;
    }
    return at;
  };

  const marksText = (): boolean =>
    charsetMarks &&
    !WIDE_BYTE_ORDER_MARKS.some((mark) =>
      lead.subarray(0, mark.length).equals(mark),
    );

  let held: Buffer = Buffer.alloc(0);
  let poisoned = false;
  /** Scans the held bytes and the `fresh` ones after them. */
  const scrub = (fresh: Buffer, final: boolean): Buffer | null => {
    if (poisoned) return null;
    const bytes = held.length === 0 ? fresh : Buffer.concat([held, fresh]);
    const scan = scanOf(bytes, held.length);
    const parts: Buffer[] = [];
    let from = 0;
    let next = from;
    const hold = (at: number): void => {
      parts.push(bytes.subarray(from, at));
      held = Buffer.from(bytes.subarray(at));
    };
    for (;;) {
      const found = find(bytes, next, scan);
      if (found === null) {
        hold(final ? bytes.length : escapeStart(bytes, from, bytes.length));
        break;
      }
      if (found.end === PARTIAL && final) {
        // No more bytes can complete it.
        next = found.start + 1;
        continue;
      }
      // Once per replacement or hold: each walks back no further than `from`.
      const start = escapeStart(bytes, from, found.start);
      if (found.end === PARTIAL) {
        hold(start);
        break;
      }
      // Replaced only through UTF-8 forms, where the marker is the reply's text.
      const inPlace =
        found.end === UNKNOWN || !replaceable || !marksText()
          ? NO_MATCH
          : matchFrom(bytes, found.start, scan.narrow);
      if (inPlace < 0) {
        poisoned = true;
        return null;
      }
      const end = pairedEnd(bytes, from, inPlace, final);
      if (end === PARTIAL) {
        hold(start);
        break;
      }
      parts.push(bytes.subarray(from, start), SCRUBBED_KEY);
      from = end;
      next = from;
    }
    return Buffer.concat(parts);
  };
  /** Bytes after the held ones, not scanned yet. */
  let pending: Uint8Array[] = [];
  let pendingLength = 0;
  function* push(received: Uint8Array): Generator<Buffer, Buffer | null> {
    if (poisoned) return null;
    if (lead.length < 4)
      lead = Buffer.concat([lead, received.subarray(0, 4 - lead.length)]);
    // Held bytes are scanned again with what follows them, so a reply
    // trickled a byte at a time would rescan a long partial match per
    // byte: it is rescanned once a quarter of its length has arrived.
    pending.push(Uint8Array.from(received));
    pendingLength += received.length;
    if (pendingLength * 4 < held.length) return Buffer.alloc(0);
    const chunk = Buffer.concat(pending);
    pending = [];
    pendingLength = 0;
    let at = 0;
    for (;;) {
      const clean = scrub(chunk.subarray(at, at + SLICE_BYTES), false);
      at += SLICE_BYTES;
      if (clean === null || at >= chunk.length) return clean;
      yield clean;
    }
  }

  return {
    holds: (value) => {
      const bytes = Buffer.from(value, 'utf8');
      const scan = scanOf(bytes);
      let next = 0;
      for (;;) {
        const found = find(bytes, next, scan);
        if (found === null) return false;
        // A header the scan can't clear is treated as holding the key.
        if (found.end !== PARTIAL) return true;
        next = found.start + 1;
      }
    },
    push,
    end: () => scrub(Buffer.concat(pending), true),
  };
}
