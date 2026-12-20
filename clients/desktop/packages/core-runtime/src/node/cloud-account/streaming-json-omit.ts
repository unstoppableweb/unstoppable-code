/**
 * A strict, streaming JSON reader for one oversized object reply (CAN-9910).
 * It keeps the top-level members a caller needs and drops the members it
 * names (`omit`), validating the full RFC 8259 grammar of every byte,
 * including the dropped values. Memory is bounded by the kept bytes plus a
 * nesting stack capped at `maxDepth`, never by the reply's size, so a caller
 * bounds the reply only by time and a total byte cap.
 *
 * The credential check runs on the raw text and on every decoded string
 * (keys and values, dropped or kept), so a JSON-escaped echo in a dropped
 * field is still refused.
 */

export type JsonOmitFeed = 'ok' | 'fail' | 'echo';

export interface JsonFieldOmitter {
  /** Feeds the next decoded piece of the reply. */
  feed(piece: string): JsonOmitFeed;
  /** The kept object's text once the reply ended on a complete object. */
  finish():
    | { readonly kind: 'ok'; readonly text: string }
    | { readonly kind: 'fail' | 'echo' };
}

type Expect =
  | 'start'
  | 'objKeyOrEnd'
  | 'objKey'
  | 'colon'
  | 'value'
  | 'arrValueOrEnd'
  | 'commaOrEnd'
  | 'done';

type NumberState =
  | 'sign'
  | 'zero'
  | 'int'
  | 'frac0'
  | 'frac'
  | 'exp0'
  | 'expSign'
  | 'exp';

const ACCEPTING_NUMBER: ReadonlySet<NumberState> = new Set([
  'zero',
  'int',
  'frac',
  'exp',
]);

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

const MAX_KEY_CHARS = 256;

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isHex(ch: string): boolean {
  return (
    (ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F')
  );
}

/** UTF-8 bytes of one UTF-16 unit; a surrogate pair counts 4 on its high half. */
function utf8Units(code: number): number {
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdbff) return 4;
  if (code >= 0xdc00 && code <= 0xdfff) return 0;
  return 3;
}

export function createJsonFieldOmitter(options: {
  readonly omit: ReadonlySet<string>;
  readonly maxKeptBytes: number;
  readonly maxDepth: number;
  readonly apiKey: string;
}): JsonFieldOmitter {
  const { omit, maxKeptBytes, maxDepth } = options;
  const apiKey = options.apiKey.trim();
  const rawOverlapLen = Math.max(apiKey.length, 64);

  const kept: string[] = [];
  let keptBytes = 0;
  let rawOverlap = '';

  // Container stack: '{' or '['. The top-level object is stack[0].
  const stack: string[] = [];
  let expect: Expect = 'start';
  let failed: 'fail' | 'echo' | null = null;

  // Top-level member bookkeeping.
  let skipping = false;
  let hasKept = false;
  let topKeyRaw = '';

  // Token state.
  let inString = false;
  let stringIsKey = false;
  let escape = 0; // 0 none, 1 after '\', 2..5 reading \u hex digits
  let hex = '';
  let decodedTail = '';
  let numberState: NumberState | null = null;
  let literal = '';

  // Chars produced while one member is kept; flushed per feed.
  let out = '';

  const emit = (ch: string): boolean => {
    if (skipping) return true;
    keptBytes += utf8Units(ch.charCodeAt(0));
    if (keptBytes > maxKeptBytes) return false;
    out += ch;
    return true;
  };

  const emitText = (text: string): boolean => {
    for (let i = 0; i < text.length; i += 1) {
      keptBytes += utf8Units(text.charCodeAt(i));
    }
    if (keptBytes > maxKeptBytes) return false;
    out += text;
    return true;
  };

  const decoded = (ch: string): boolean => {
    if (!apiKey) return true;
    decodedTail += ch;
    if (decodedTail.length >= apiKey.length) {
      if (decodedTail.includes(apiKey)) return false;
      // Keep only what could start an echo; a one-character key keeps none.
      decodedTail =
        apiKey.length > 1 ? decodedTail.slice(-(apiKey.length - 1)) : '';
    }
    return true;
  };

  /** A value ended: the container now expects a comma or its close. */
  const valueEnded = (): void => {
    expect = stack.length === 0 ? 'done' : 'commaOrEnd';
  };

  const open = (ch: '{' | '['): boolean => {
    if (stack.length >= maxDepth) return false;
    stack.push(ch);
    expect = ch === '{' ? 'objKeyOrEnd' : 'arrValueOrEnd';
    return true;
  };

  /** Starts a value at `ch`; false refuses the reply. */
  const startValue = (ch: string): boolean => {
    if (ch === '{' || ch === '[') {
      if (!emit(ch)) return false;
      return open(ch);
    }
    if (ch === '"') {
      if (!emit(ch)) return false;
      inString = true;
      stringIsKey = false;
      escape = 0;
      decodedTail = '';
      return true;
    }
    if (ch === '-' || isDigit(ch)) {
      if (!emit(ch)) return false;
      numberState = ch === '-' ? 'sign' : ch === '0' ? 'zero' : 'int';
      return true;
    }
    if (ch === 't' || ch === 'f' || ch === 'n') {
      if (!emit(ch)) return false;
      literal = ch === 't' ? 'rue' : ch === 'f' ? 'alse' : 'ull';
      return true;
    }
    return false;
  };

  /** Closes the container at `ch`; false refuses the reply. */
  const close = (ch: string): boolean => {
    const top = stack[stack.length - 1];
    if ((ch === '}' && top !== '{') || (ch === ']' && top !== '['))
      return false;
    stack.pop();
    if (stack.length === 0) {
      // The top-level object's close is always kept.
      skipping = false;
      if (!emitText('}')) return false;
      expect = 'done';
      return true;
    }
    if (!emit(ch)) return false;
    if (stack.length === 1) skipping = false;
    valueEnded();
    return true;
  };

  /** Advances a number by `ch`; returns 'more' while the number continues. */
  const stepNumber = (ch: string): 'more' | 'end' | 'fail' => {
    const s = numberState;
    if (s === null) return 'fail';
    let next: NumberState | null = null;
    switch (s) {
      case 'sign':
        next = ch === '0' ? 'zero' : isDigit(ch) ? 'int' : null;
        if (next === null) return 'fail';
        break;
      case 'zero':
        if (ch === '.') next = 'frac0';
        else if (ch === 'e' || ch === 'E') next = 'exp0';
        break;
      case 'int':
        if (isDigit(ch)) next = 'int';
        else if (ch === '.') next = 'frac0';
        else if (ch === 'e' || ch === 'E') next = 'exp0';
        break;
      case 'frac0':
        if (!isDigit(ch)) return 'fail';
        next = 'frac';
        break;
      case 'frac':
        if (isDigit(ch)) next = 'frac';
        else if (ch === 'e' || ch === 'E') next = 'exp0';
        break;
      case 'exp0':
        if (ch === '+' || ch === '-') next = 'expSign';
        else if (isDigit(ch)) next = 'exp';
        else return 'fail';
        break;
      case 'expSign':
        if (!isDigit(ch)) return 'fail';
        next = 'exp';
        break;
      case 'exp':
        if (isDigit(ch)) next = 'exp';
        break;
    }
    if (next !== null) {
      numberState = next;
      return emit(ch) ? 'more' : 'fail';
    }
    if (!ACCEPTING_NUMBER.has(s)) return 'fail';
    numberState = null;
    return 'end';
  };

  const step = (ch: string): JsonOmitFeed => {
    if (inString) {
      if (escape === 1) {
        if (ch === 'u') {
          escape = 2;
          hex = '';
        } else {
          const simple = SIMPLE_ESCAPES[ch];
          if (simple === undefined) return 'fail';
          escape = 0;
          if (!decoded(simple)) return 'echo';
        }
      } else if (escape >= 2) {
        if (!isHex(ch)) return 'fail';
        hex += ch;
        escape += 1;
        if (escape === 6) {
          escape = 0;
          if (!decoded(String.fromCharCode(parseInt(hex, 16)))) return 'echo';
        }
      } else if (ch === '\\') {
        escape = 1;
      } else if (ch === '"') {
        inString = false;
      } else {
        if (ch.charCodeAt(0) < 0x20) return 'fail';
        if (!decoded(ch)) return 'echo';
      }
      if (stringIsKey) {
        topKeyRaw += ch;
        if (topKeyRaw.length > MAX_KEY_CHARS) return 'fail';
        if (!inString) {
          let key: unknown;
          try {
            key = JSON.parse(topKeyRaw);
          } catch {
            return 'fail';
          }
          if (typeof key !== 'string') return 'fail';
          skipping = omit.has(key);
          expect = 'colon';
        }
        return 'ok';
      }
      if (!emit(ch)) return 'fail';
      if (!inString) {
        if (expect === 'objKey' || expect === 'objKeyOrEnd') expect = 'colon';
        else valueEnded();
      }
      return 'ok';
    }

    if (literal) {
      if (ch !== literal[0]) return 'fail';
      literal = literal.slice(1);
      if (!emit(ch)) return 'fail';
      if (!literal) valueEnded();
      return 'ok';
    }

    if (numberState !== null) {
      const r = stepNumber(ch);
      if (r === 'fail') return 'fail';
      if (r === 'more') return 'ok';
      valueEnded();
      // The delimiter is processed below.
    }

    if (isWs(ch)) return 'ok';

    switch (expect) {
      case 'start':
        if (ch !== '{') return 'fail';
        if (!emitText('{')) return 'fail';
        stack.push('{');
        expect = 'objKeyOrEnd';
        return 'ok';
      case 'objKeyOrEnd':
      case 'objKey':
        if (ch === '}' && expect === 'objKeyOrEnd')
          return close(ch) ? 'ok' : 'fail';
        if (ch !== '"') return 'fail';
        decodedTail = '';
        escape = 0;
        inString = true;
        if (stack.length === 1) {
          stringIsKey = true;
          topKeyRaw = '"';
          return 'ok';
        }
        stringIsKey = false;
        return emit(ch) ? 'ok' : 'fail';
      case 'colon':
        if (ch !== ':') return 'fail';
        if (stack.length === 1) {
          if (!skipping) {
            if (!emitText(`${hasKept ? ',' : ''}${topKeyRaw}:`)) return 'fail';
            hasKept = true;
          }
        } else if (!emit(ch)) return 'fail';
        expect = 'value';
        return 'ok';
      case 'value':
        return startValue(ch) ? 'ok' : 'fail';
      case 'arrValueOrEnd':
        if (ch === ']') return close(ch) ? 'ok' : 'fail';
        return startValue(ch) ? 'ok' : 'fail';
      case 'commaOrEnd':
        if (ch === '}' || ch === ']') return close(ch) ? 'ok' : 'fail';
        if (ch !== ',') return 'fail';
        if (stack.length === 1) {
          // Top-level separators are written with the next kept key.
          skipping = false;
          expect = 'objKey';
          return 'ok';
        }
        if (!emit(ch)) return 'fail';
        expect = stack[stack.length - 1] === '{' ? 'objKey' : 'value';
        return 'ok';
      case 'done':
        return 'fail';
    }
  };

  return {
    feed(piece) {
      if (failed) return failed;
      if (apiKey && (rawOverlap + piece).includes(apiKey)) {
        failed = 'echo';
        return failed;
      }
      rawOverlap = (rawOverlap + piece).slice(-rawOverlapLen);
      for (let i = 0; i < piece.length; i += 1) {
        const r = step(piece[i] ?? '');
        if (r !== 'ok') {
          failed = r;
          out = '';
          return r;
        }
      }
      if (out) {
        kept.push(out);
        out = '';
      }
      return 'ok';
    },
    finish() {
      if (failed) return { kind: failed };
      if (expect !== 'done' || inString || literal || numberState !== null)
        return { kind: 'fail' };
      return { kind: 'ok', text: kept.join('') };
    },
  };
}
