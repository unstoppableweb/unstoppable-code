import { open } from 'node:fs/promises';
import { isErrnoException } from '../type-guards';
import type { SidebarGroupWorkEntryRow } from '../sidebar-groups/registry-reconcile';

const SAFE_WORK_ENTRY_ID = /^[a-z0-9][a-z0-9-]*$/;
const CHUNK_SIZE = 64 * 1024;
const MAX_JSON_DEPTH = 4096;
const MAX_TRACKED_KEY_LENGTH = 16;
const MAX_WORK_ENTRY_ID_LENGTH = 4096;
// Exact decimal-to-double rounding needs at most 768 significant digits (the
// longest halfway point between doubles); past this cap one nonzero sticky
// digit stands in for the rest, so `Number` rounds as `JSON.parse` does.
const MAX_SIGNIFICANT_DIGITS = 800;
const MAX_ABS_EXPONENT = 1_000_000_000;
const MAX_PROJECTED_BYTES = 16 * 1024 * 1024;

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined);
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function openWithSignal(
  filePath: string,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof open>>> {
  signal?.throwIfAborted();
  const openPromise = open(filePath, 'r');
  if (!signal) return openPromise;
  let settled = false;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      // The `openPromise` fulfillment handler owns closing any late handle so
      // `handle.close()` is invoked exactly once.
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    openPromise.then(
      (handle) => {
        signal.removeEventListener('abort', onAbort);
        if (settled || signal.aborted) {
          void handle.close().catch(() => undefined);
          if (!settled) {
            settled = true;
            reject(createAbortError(signal));
          }
          return;
        }
        settled = true;
        resolve(handle);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function invalidRegistry(): never {
  throw new Error('Invalid work-entry registry');
}

interface EntryDraft {
  hasId: boolean;
  id?: string;
  hasCreatedAt: boolean;
  createdAtIsString: boolean;
  hasTitle: boolean;
  titleIsString: boolean;
  pinned: boolean;
  hidden: boolean;
}

type ObjectExpect = 'key-or-end' | 'key' | 'colon' | 'value' | 'comma-or-end';
type ArrayExpect = 'value-or-end' | 'value' | 'comma-or-end';

type Frame =
  | { kind: 'root'; seen: boolean }
  | { kind: 'top-object'; expect: ObjectExpect; currentKey?: string }
  | { kind: 'entries-array'; expect: ArrayExpect }
  | {
      kind: 'entry-object';
      expect: ObjectExpect;
      currentKey?: string;
      entry: EntryDraft;
    }
  | { kind: 'skip-object'; expect: ObjectExpect }
  | { kind: 'skip-array'; expect: ArrayExpect };

type StringCaptureMode = 'none' | 'key' | 'id' | 'non-empty';

type NumberState =
  | 'neg'
  | 'zero'
  | 'int'
  | 'dot'
  | 'frac'
  | 'exp-sign'
  | 'exp-start'
  | 'exp';

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isSafeIdChar(code: number, isFirst: boolean): boolean {
  const alphaNum =
    (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
  return isFirst ? alphaNum : alphaNum || code === 0x2d;
}

function createStreamingWorkEntryParser(): {
  feed(chunk: string): void;
  finish(): SidebarGroupWorkEntryRow[];
} {
  const frames: Frame[] = [{ kind: 'root', seen: false }];
  let seenVersion = false;
  let versionIsOne = false;
  let seenEntries = false;
  let entriesValid = false;
  let entries: SidebarGroupWorkEntryRow[] = [];
  let projectedBytes = 0;

  let mode: 'idle' | 'string' | 'number' | 'literal' = 'idle';

  // String lexer state.
  let stringState: 'normal' | 'escape' | 'unicode' = 'normal';
  let stringCapture: StringCaptureMode = 'none';
  let stringBuffer = '';
  let stringValid = true;
  let stringLength = 0;
  let unicodeDigits = 0;
  let unicodeValue = 0;

  // Number lexer state (O(1)-memory normalized IEEE-754 evaluator).
  let numberState: NumberState = 'zero';
  let numberCapture: 'none' | 'version' | 'hidden' = 'none';
  let numNeg = false;
  let numSigDigits = '';
  let numExtraNonZero = false;
  let numIntSigCount = 0;
  let numLeadingFracZeros = 0;
  let numExpNeg = false;
  let numExpAbs = 0;

  // Literal lexer state ('true' | 'false' | 'null').
  let literalTarget = '';
  let literalIndex = 0;

  function topFrame(): Frame {
    const frame = frames[frames.length - 1];
    if (!frame) invalidRegistry();
    return frame;
  }

  function expectValueSlot(): Frame {
    const frame = topFrame();
    switch (frame.kind) {
      case 'root':
        if (frame.seen) invalidRegistry();
        return frame;
      case 'top-object':
      case 'entry-object':
      case 'skip-object':
        if (frame.expect !== 'value') invalidRegistry();
        return frame;
      case 'entries-array':
      case 'skip-array':
        if (frame.expect !== 'value-or-end' && frame.expect !== 'value')
          invalidRegistry();
        return frame;
    }
  }

  function finishValueSlot(frame: Frame): void {
    switch (frame.kind) {
      case 'root':
        frame.seen = true;
        break;
      case 'top-object':
      case 'entry-object':
        frame.expect = 'comma-or-end';
        frame.currentKey = undefined;
        break;
      case 'skip-object':
      case 'entries-array':
      case 'skip-array':
        frame.expect = 'comma-or-end';
        break;
    }
  }

  function invalidateEntries(): void {
    entriesValid = false;
    entries = [];
    projectedBytes = 0;
  }

  function recordNonArrayTopKey(
    frame: Extract<Frame, { kind: 'top-object' }>,
    isVersionOne: boolean,
  ): void {
    if (frame.currentKey === 'version') {
      seenVersion = true;
      versionIsOne = isVersionOne;
    } else if (frame.currentKey === 'entries') {
      seenEntries = true;
      invalidateEntries();
    }
  }

  function recordEntryField(
    frame: Extract<Frame, { kind: 'entry-object' }>,
    kind: 'string' | 'number' | 'boolean' | 'null' | 'container',
    value: {
      readonly id?: string;
      readonly idValid?: boolean;
      readonly nonEmpty?: boolean;
      readonly bool?: boolean;
      readonly nonZero?: boolean;
    },
  ): void {
    const { currentKey, entry } = frame;
    if (currentKey === 'id') {
      entry.hasId = true;
      entry.id = kind === 'string' && value.idValid ? value.id : undefined;
    } else if (currentKey === 'createdAt') {
      entry.hasCreatedAt = true;
      entry.createdAtIsString = kind === 'string';
    } else if (currentKey === 'title') {
      entry.hasTitle = true;
      entry.titleIsString = kind === 'string';
    } else if (currentKey === 'pinned') {
      entry.pinned = kind === 'boolean' && value.bool === true;
    } else if (currentKey === 'hidden') {
      entry.hidden =
        (kind === 'boolean' && value.bool === true) ||
        (kind === 'string' && value.nonEmpty === true) ||
        (kind === 'number' && value.nonZero === true) ||
        kind === 'container';
    }
  }

  function startString(): void {
    const frame = topFrame();
    let capture: StringCaptureMode = 'none';
    if (frame.kind === 'top-object' || frame.kind === 'entry-object') {
      if (frame.expect === 'key-or-end' || frame.expect === 'key') {
        capture = 'key';
      } else if (frame.expect === 'value') {
        if (frame.kind === 'entry-object') {
          if (frame.currentKey === 'id') capture = 'id';
          else if (frame.currentKey === 'hidden') capture = 'non-empty';
        }
      } else {
        invalidRegistry();
      }
    } else if (frame.kind === 'skip-object') {
      if (
        frame.expect !== 'key-or-end' &&
        frame.expect !== 'key' &&
        frame.expect !== 'value'
      ) {
        invalidRegistry();
      }
    } else if (frame.kind === 'entries-array') {
      if (frame.expect !== 'value-or-end' && frame.expect !== 'value') {
        invalidRegistry();
      }
      // Valid JSON, invalid row shape: invalidate this `entries` array so a
      // later top-level `"entries"` key can still replace it like `JSON.parse`.
      invalidateEntries();
    } else if (frame.kind === 'skip-array') {
      if (frame.expect !== 'value-or-end' && frame.expect !== 'value') {
        invalidRegistry();
      }
    } else {
      // Root must be an object.
      invalidRegistry();
    }

    mode = 'string';
    stringState = 'normal';
    stringCapture = capture;
    stringBuffer = '';
    stringValid = true;
    stringLength = 0;
    unicodeDigits = 0;
    unicodeValue = 0;
  }

  function appendStringChar(code: number): void {
    stringLength += 1;
    if (stringCapture === 'key') {
      if (stringBuffer.length < MAX_TRACKED_KEY_LENGTH) {
        stringBuffer += String.fromCharCode(code);
      } else {
        stringValid = false;
      }
    } else if (stringCapture === 'id') {
      if (
        stringValid &&
        stringLength <= MAX_WORK_ENTRY_ID_LENGTH &&
        isSafeIdChar(code, stringLength === 1)
      ) {
        stringBuffer += String.fromCharCode(code);
      } else {
        stringValid = false;
      }
    }
  }

  function completeString(): void {
    const frame = topFrame();
    mode = 'idle';
    if (
      (frame.kind === 'top-object' ||
        frame.kind === 'entry-object' ||
        frame.kind === 'skip-object') &&
      (frame.expect === 'key-or-end' || frame.expect === 'key')
    ) {
      if (frame.kind !== 'skip-object') {
        frame.currentKey = stringValid ? stringBuffer : undefined;
      }
      frame.expect = 'colon';
      return;
    }

    if (frame.kind === 'top-object') {
      recordNonArrayTopKey(frame, false);
    } else if (frame.kind === 'entry-object') {
      recordEntryField(frame, 'string', {
        id: stringBuffer,
        idValid: stringValid && stringLength > 0,
        nonEmpty: stringLength > 0,
      });
    }
    finishValueSlot(frame);
  }

  function recordIntDigit(ch: string): void {
    if (numberCapture === 'none') return;
    if (numSigDigits.length === 0) {
      if (ch === '0') return;
      numSigDigits = ch;
      numIntSigCount = 1;
      return;
    }
    numIntSigCount += 1;
    if (numSigDigits.length < MAX_SIGNIFICANT_DIGITS) {
      numSigDigits += ch;
    } else if (ch !== '0') {
      numExtraNonZero = true;
    }
  }

  function recordFracDigit(ch: string): void {
    if (numberCapture === 'none') return;
    if (numSigDigits.length === 0) {
      if (ch === '0') {
        numLeadingFracZeros += 1;
        return;
      }
      numSigDigits = ch;
      return;
    }
    if (numSigDigits.length < MAX_SIGNIFICANT_DIGITS) {
      numSigDigits += ch;
    } else if (ch !== '0') {
      numExtraNonZero = true;
    }
  }

  function recordExpDigit(code: number): void {
    if (numberCapture === 'none') return;
    numExpAbs = Math.min(MAX_ABS_EXPONENT, numExpAbs * 10 + (code - 0x30));
  }

  function evaluateCapturedNumber(): number {
    if (numSigDigits.length === 0) return 0;
    const signedExp = numExpNeg ? -numExpAbs : numExpAbs;
    const sciExp =
      numIntSigCount > 0
        ? numIntSigCount - 1 + signedExp
        : -(numLeadingFracZeros + 1) + signedExp;
    if (sciExp > 400) return numNeg ? -Infinity : Infinity;
    if (sciExp < -400) return 0;
    const mantissa = `${numSigDigits.charAt(0)}.${numSigDigits.slice(1)}${numExtraNonZero ? '1' : ''}`;
    return Number(`${numNeg ? '-' : ''}${mantissa}e${sciExp}`);
  }

  function startNumber(firstChar: string): void {
    const frame = expectValueSlot();
    if (frame.kind === 'root') {
      invalidRegistry();
    }
    if (frame.kind === 'entries-array') {
      invalidateEntries();
    }
    mode = 'number';
    if (frame.kind === 'top-object' && frame.currentKey === 'version') {
      numberCapture = 'version';
    } else if (frame.kind === 'entry-object' && frame.currentKey === 'hidden') {
      numberCapture = 'hidden';
    } else {
      numberCapture = 'none';
    }
    numNeg = firstChar === '-';
    numSigDigits = '';
    numExtraNonZero = false;
    numIntSigCount = 0;
    numLeadingFracZeros = 0;
    numExpNeg = false;
    numExpAbs = 0;
    if (firstChar === '-') {
      numberState = 'neg';
    } else if (firstChar === '0') {
      numberState = 'zero';
    } else {
      numberState = 'int';
      recordIntDigit(firstChar);
    }
  }

  function completeNumber(): void {
    if (
      numberState !== 'zero' &&
      numberState !== 'int' &&
      numberState !== 'frac' &&
      numberState !== 'exp'
    ) {
      invalidRegistry();
    }
    mode = 'idle';
    const frame = topFrame();
    if (frame.kind === 'top-object') {
      const isOne =
        numberCapture === 'version' && evaluateCapturedNumber() === 1;
      recordNonArrayTopKey(frame, isOne);
    } else if (frame.kind === 'entry-object') {
      const nonZero =
        numberCapture === 'hidden' && evaluateCapturedNumber() !== 0;
      recordEntryField(frame, 'number', { nonZero });
    }
    finishValueSlot(frame);
  }

  function startLiteral(target: 'true' | 'false' | 'null'): void {
    const frame = expectValueSlot();
    if (frame.kind === 'root') {
      invalidRegistry();
    }
    if (frame.kind === 'entries-array') {
      invalidateEntries();
    }
    mode = 'literal';
    literalTarget = target;
    literalIndex = 1;
  }

  function completeLiteral(): void {
    mode = 'idle';
    const frame = topFrame();
    if (frame.kind === 'top-object') {
      recordNonArrayTopKey(frame, false);
    } else if (frame.kind === 'entry-object') {
      if (literalTarget === 'null') {
        recordEntryField(frame, 'null', {});
      } else {
        recordEntryField(frame, 'boolean', { bool: literalTarget === 'true' });
      }
    }
    finishValueSlot(frame);
  }

  function processIdleChar(ch: string, code: number): void {
    if (isJsonWhitespace(code)) return;

    if (ch === '{') {
      const parent = expectValueSlot();
      if (frames.length >= MAX_JSON_DEPTH) invalidRegistry();
      if (parent.kind === 'root') {
        frames.push({ kind: 'top-object', expect: 'key-or-end' });
      } else if (parent.kind === 'entries-array') {
        frames.push({
          kind: 'entry-object',
          expect: 'key-or-end',
          entry: {
            hasId: false,
            hasCreatedAt: false,
            createdAtIsString: false,
            hasTitle: false,
            titleIsString: false,
            pinned: false,
            hidden: false,
          },
        });
      } else {
        if (parent.kind === 'top-object') recordNonArrayTopKey(parent, false);
        else if (parent.kind === 'entry-object')
          recordEntryField(parent, 'container', {});
        frames.push({ kind: 'skip-object', expect: 'key-or-end' });
      }
      return;
    }

    if (ch === '}') {
      const frame = topFrame();
      if (
        (frame.kind !== 'top-object' &&
          frame.kind !== 'entry-object' &&
          frame.kind !== 'skip-object') ||
        (frame.expect !== 'key-or-end' && frame.expect !== 'comma-or-end')
      ) {
        invalidRegistry();
      }
      frames.pop();
      if (frame.kind === 'entry-object') {
        const { entry } = frame;
        if (
          !entry.hasId ||
          typeof entry.id !== 'string' ||
          !SAFE_WORK_ENTRY_ID.test(entry.id) ||
          !entry.hasCreatedAt ||
          !entry.createdAtIsString ||
          (entry.hasTitle && !entry.titleIsString)
        ) {
          invalidateEntries();
        } else if (entriesValid) {
          projectedBytes += entry.id.length + 32;
          if (projectedBytes > MAX_PROJECTED_BYTES) {
            throw new Error(
              `Work-entry sidebar projection exceeds ${MAX_PROJECTED_BYTES} bytes.`,
            );
          }
          entries.push({
            id: entry.id,
            ...(entry.pinned ? { pinned: true } : {}),
            ...(entry.hidden ? { hidden: true } : {}),
          });
        }
      }
      finishValueSlot(topFrame());
      return;
    }

    if (ch === '[') {
      const parent = expectValueSlot();
      if (parent.kind === 'root') {
        invalidRegistry();
      }
      if (frames.length >= MAX_JSON_DEPTH) invalidRegistry();
      if (parent.kind === 'top-object' && parent.currentKey === 'entries') {
        seenEntries = true;
        entriesValid = true;
        entries = [];
        projectedBytes = 0;
        frames.push({ kind: 'entries-array', expect: 'value-or-end' });
      } else {
        if (parent.kind === 'top-object') recordNonArrayTopKey(parent, false);
        else if (parent.kind === 'entries-array') invalidateEntries();
        else if (parent.kind === 'entry-object')
          recordEntryField(parent, 'container', {});
        frames.push({ kind: 'skip-array', expect: 'value-or-end' });
      }
      return;
    }

    if (ch === ']') {
      const frame = topFrame();
      if (
        (frame.kind !== 'entries-array' && frame.kind !== 'skip-array') ||
        (frame.expect !== 'value-or-end' && frame.expect !== 'comma-or-end')
      ) {
        invalidRegistry();
      }
      frames.pop();
      finishValueSlot(topFrame());
      return;
    }

    if (ch === ':') {
      const frame = topFrame();
      if (
        (frame.kind !== 'top-object' &&
          frame.kind !== 'entry-object' &&
          frame.kind !== 'skip-object') ||
        frame.expect !== 'colon'
      ) {
        invalidRegistry();
      }
      frame.expect = 'value';
      return;
    }

    if (ch === ',') {
      const frame = topFrame();
      if (frame.kind === 'root' || frame.expect !== 'comma-or-end') {
        invalidRegistry();
      }
      frame.expect =
        frame.kind === 'entries-array' || frame.kind === 'skip-array'
          ? 'value'
          : 'key';
      return;
    }

    if (ch === '"') {
      startString();
      return;
    }

    if (ch === 't') {
      startLiteral('true');
      return;
    }
    if (ch === 'f') {
      startLiteral('false');
      return;
    }
    if (ch === 'n') {
      startLiteral('null');
      return;
    }
    if (ch === '-' || isDigit(code)) {
      startNumber(ch);
      return;
    }

    invalidRegistry();
  }

  function feed(chunk: string): void {
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk.charAt(i);
      const code = chunk.charCodeAt(i);

      if (mode === 'idle') {
        processIdleChar(ch, code);
        continue;
      }

      if (mode === 'string') {
        if (stringState === 'normal') {
          if (ch === '"') {
            completeString();
          } else if (ch === '\\') {
            stringState = 'escape';
          } else if (code < 0x20) {
            invalidRegistry();
          } else {
            appendStringChar(code);
          }
        } else if (stringState === 'escape') {
          if (ch === 'u') {
            stringState = 'unicode';
            unicodeDigits = 0;
            unicodeValue = 0;
          } else {
            let escaped: number;
            switch (ch) {
              case '"':
                escaped = 0x22;
                break;
              case '\\':
                escaped = 0x5c;
                break;
              case '/':
                escaped = 0x2f;
                break;
              case 'b':
                escaped = 0x08;
                break;
              case 'f':
                escaped = 0x0c;
                break;
              case 'n':
                escaped = 0x0a;
                break;
              case 'r':
                escaped = 0x0d;
                break;
              case 't':
                escaped = 0x09;
                break;
              default:
                invalidRegistry();
            }
            stringState = 'normal';
            appendStringChar(escaped);
          }
        } else {
          if (!isHexDigit(code)) invalidRegistry();
          const nibble =
            code <= 0x39
              ? code - 0x30
              : code <= 0x46
                ? code - 0x41 + 10
                : code - 0x61 + 10;
          unicodeValue = (unicodeValue << 4) | nibble;
          unicodeDigits += 1;
          if (unicodeDigits === 4) {
            stringState = 'normal';
            appendStringChar(unicodeValue);
          }
        }
        continue;
      }

      if (mode === 'literal') {
        if (ch !== literalTarget.charAt(literalIndex)) invalidRegistry();
        literalIndex += 1;
        if (literalIndex === literalTarget.length) completeLiteral();
        continue;
      }

      // mode === 'number'
      let consumed = false;
      switch (numberState) {
        case 'neg':
          if (ch === '0') {
            numberState = 'zero';
            consumed = true;
          } else if (code >= 0x31 && code <= 0x39) {
            numberState = 'int';
            recordIntDigit(ch);
            consumed = true;
          } else {
            invalidRegistry();
          }
          break;
        case 'zero':
          if (ch === '.') {
            numberState = 'dot';
            consumed = true;
          } else if (ch === 'e' || ch === 'E') {
            numberState = 'exp-sign';
            consumed = true;
          }
          break;
        case 'int':
          if (isDigit(code)) {
            recordIntDigit(ch);
            consumed = true;
          } else if (ch === '.') {
            numberState = 'dot';
            consumed = true;
          } else if (ch === 'e' || ch === 'E') {
            numberState = 'exp-sign';
            consumed = true;
          }
          break;
        case 'dot':
          if (isDigit(code)) {
            recordFracDigit(ch);
            numberState = 'frac';
            consumed = true;
          } else {
            invalidRegistry();
          }
          break;
        case 'frac':
          if (isDigit(code)) {
            recordFracDigit(ch);
            consumed = true;
          } else if (ch === 'e' || ch === 'E') {
            numberState = 'exp-sign';
            consumed = true;
          }
          break;
        case 'exp-sign':
          if (ch === '+' || ch === '-') {
            numExpNeg = ch === '-';
            numberState = 'exp-start';
            consumed = true;
          } else if (isDigit(code)) {
            recordExpDigit(code);
            numberState = 'exp';
            consumed = true;
          } else {
            invalidRegistry();
          }
          break;
        case 'exp-start':
          if (isDigit(code)) {
            recordExpDigit(code);
            numberState = 'exp';
            consumed = true;
          } else {
            invalidRegistry();
          }
          break;
        case 'exp':
          if (isDigit(code)) {
            recordExpDigit(code);
            consumed = true;
          }
          break;
      }
      if (!consumed) {
        completeNumber();
        processIdleChar(ch, code);
      }
    }
  }

  function finish(): SidebarGroupWorkEntryRow[] {
    if (mode === 'number') {
      completeNumber();
    } else if (mode !== 'idle') {
      invalidRegistry();
    }
    const root = frames[0];
    if (
      frames.length !== 1 ||
      !root ||
      root.kind !== 'root' ||
      !root.seen ||
      !seenVersion ||
      !versionIsOne ||
      !seenEntries ||
      !entriesValid
    ) {
      invalidRegistry();
    }
    return entries;
  }

  return { feed, finish };
}

/**
 * Streams a `work-entries.json` file from a single open file handle, strictly
 * validating the JSON and registry envelope while projecting only the IDs and
 * eligibility fields needed for sidebar grouping (`id`, `pinned`, `hidden`).
 * Arbitrary-size fields such as `summary` are validated and discarded without
 * buffering, so valid registries of any size stay readable and cancellable
 * chunk-by-chunk (CAN-9905).
 */
export async function streamWorkEntriesForSidebarGroups(
  filePath: string,
  signal?: AbortSignal,
): Promise<readonly SidebarGroupWorkEntryRow[]> {
  signal?.throwIfAborted();
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openWithSignal(filePath, signal);
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  const parser = createStreamingWorkEntryParser();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  let pendingRead: Promise<unknown> | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const readPromise = handle.read(buffer, 0, CHUNK_SIZE, null);
      pendingRead = readPromise;
      const { bytesRead } = await awaitWithSignal(readPromise, signal);
      pendingRead = undefined;
      if (bytesRead === 0) break;
      signal?.throwIfAborted();
      parser.feed(
        decoder.decode(buffer.subarray(0, bytesRead), { stream: true }),
      );
    }
    signal?.throwIfAborted();
    const trailing = decoder.decode();
    if (trailing.length > 0) parser.feed(trailing);
    return parser.finish();
  } finally {
    await handle.close().catch(() => {
      if (pendingRead) {
        void pendingRead.finally(() => handle.close().catch(() => undefined));
      }
    });
  }
}
