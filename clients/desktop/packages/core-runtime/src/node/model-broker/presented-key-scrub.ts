const MIN_SCRUBBED_KEY_LENGTH = 8;
const SCRUBBED_KEY = Buffer.from('[redacted]');

type Encoding = readonly (readonly number[])[];

const NO_MATCH = -1;
const PARTIAL = -2;
const UNKNOWN = -3;

const FRAMES_PER_BYTE = 8;
const FRAMES_PER_HELD_BYTE = 2;
const MIN_FRAMES = 1024;
const SLICE_BYTES = 16 * 1024;

const byte = (text: string): number => text.charCodeAt(0);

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

type ByteOrder = (low: readonly number[], high: readonly number[]) => Encoding;
const BYTE_ORDERS: readonly ByteOrder[] = [
  (low, high) => [low, high],
  (low, high) => [high, low],
];

interface CharacterForms {
  readonly narrow: readonly Encoding[];
  readonly wide: readonly Encoding[];
}

function characterEncodings(character: string): CharacterForms {
  const utf8 = [...Buffer.from(character, 'utf8')];
  const units = Array.from({ length: character.length }, (_, unit) =>
    character.charCodeAt(unit),
  );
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
const UNICODE_ESCAPE_BYTES = 6;
const PERCENT = byte('%');
const HEX_DIGITS = new Set(Buffer.from('0123456789abcdefABCDEF'));

const MARKER_ENCODING =
  /^(?:utf-8|windows-\d+|iso-8859-\d+(?:-i)?|koi8-[ru]|ibm866|macintosh|x-mac-cyrillic|x-user-defined)$/;
const WIDE_BYTE_ORDER_MARKS = [
  [0x00, 0x00, 0xfe, 0xff],
  [0xff, 0xfe],
  [0xfe, 0xff],
].map((mark) => Buffer.from(mark));

function marksInPlace(contentType: string | null | undefined): boolean {
  for (const [, label = ''] of (contentType ?? '').matchAll(
    /charset\s*=\s*"?([^";\s]*)/gi,
  )) {
    try {
      if (!MARKER_ENCODING.test(new TextDecoder(label).encoding)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface PresentedKeyScrubber {
  holds(value: string): boolean;
  push(chunk: Uint8Array): Generator<Buffer, Buffer | null>;
  end(): Buffer | null;
}

export function presentedKeyScrubber(
  key: string,
  contentType?: string | null,
): PresentedKeyScrubber {
  const forms = Array.from(key, characterEncodings);
  const narrowCharacters = forms.map((form) => form.narrow);
  const characters = forms.map((form) => [...form.narrow, ...form.wide]);
  const startsKey = new Set(
    characters[0]?.flatMap((encoding) => encoding[0] ?? []) ?? [],
  );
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
  let lead: Buffer = Buffer.alloc(0);

  interface Search {
    readonly characters: readonly (readonly Encoding[])[];
    readonly memo: Map<number, number>;
    frames: number;
  }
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

  interface Frame {
    readonly index: number;
    readonly at: number;
    readonly state: number;
    next: number;
    result: number;
  }

  const matchFrom = (bytes: Buffer, start: number, search: Search): number => {
    const { memo, characters: table } = search;
    const stack: Frame[] = [];
    const enter = (index: number, at: number): number | null => {
      if (index === table.length) return at;
      const state = index * (bytes.length + 1) + at;
      const known = memo.get(state);
      if (known !== undefined) return known;
      search.frames -= 1;
      if (search.frames < 0) return UNKNOWN;
      stack.push({ index, at, state, next: 0, result: NO_MATCH });
      return null;
    };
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
        next = found.start + 1;
        continue;
      }
      const start = escapeStart(bytes, from, found.start);
      if (found.end === PARTIAL) {
        hold(start);
        break;
      }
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
  let pending: Uint8Array[] = [];
  let pendingLength = 0;
  function* push(received: Uint8Array): Generator<Buffer, Buffer | null> {
    if (poisoned) return null;
    if (lead.length < 4)
      lead = Buffer.concat([lead, received.subarray(0, 4 - lead.length)]);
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
        if (found.end !== PARTIAL) return true;
        next = found.start + 1;
      }
    },
    push,
    end: () => scrub(Buffer.concat(pending), true),
  };
}

export function presentedKeysScrubber(
  keys: readonly string[],
  contentType?: string | null,
): PresentedKeyScrubber {
  const scrubbers = [...new Set(keys)]
    .filter((key) => key !== '')
    .sort((left, right) => right.length - left.length)
    .map((key) => presentedKeyScrubber(key, contentType));

  function* through(
    index: number,
    chunk: Uint8Array,
  ): Generator<Buffer, Buffer | null> {
    const scrubber = scrubbers[index];
    if (scrubber === undefined) return Buffer.from(chunk);
    const slices = scrubber.push(chunk);
    for (;;) {
      const step = slices.next();
      if (step.value === null) return null;
      const clean = yield* through(index + 1, step.value);
      if (clean === null || step.done) return clean;
      yield clean;
    }
  }

  const drained = (
    scrubber: PresentedKeyScrubber,
    chunk: Buffer,
  ): Buffer | null => {
    const parts: Buffer[] = [];
    const slices = scrubber.push(chunk);
    for (;;) {
      const step = slices.next();
      if (step.value === null) return null;
      parts.push(step.value);
      if (step.done) break;
    }
    const last = scrubber.end();
    return last === null ? null : Buffer.concat([...parts, last]);
  };

  return {
    holds: (value) => scrubbers.some((scrubber) => scrubber.holds(value)),
    push: (chunk) => through(0, chunk),
    end: () =>
      scrubbers.reduce<Buffer | null>(
        (tail, scrubber) => tail && drained(scrubber, tail),
        Buffer.alloc(0),
      ),
  };
}
