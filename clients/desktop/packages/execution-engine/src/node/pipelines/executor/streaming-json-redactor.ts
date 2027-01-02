import { OverlapMatcher } from '../../../lib/overlap-matcher';
import { withJsonEscapedVariants } from '../../../lib/redaction';
import {
  FrameStack,
  IdentityText,
  KeyIdentityIndex,
  TokenBuffer,
  digestPush,
  digestStart,
  type DigestState,
} from './bounded-json-state';

export const streamingRedactionWorkCounters = {
  charsScanned: 0,
  windowCompactions: 0,
  maxWindowChars: 0,
  maxWindowParts: 0,
  tokenChars: 0,
  replayedChars: 0,
};

export interface RecordSource {
  chunks(): AsyncIterable<string>;
}

type Expect =
  | 'value'
  | 'afterValue'
  | 'key'
  | 'colon'
  | 'firstKeyOrEnd'
  | 'firstValueOrEnd';

class ScalarTokenValidator {
  private state = 0;
  private literal = '';

  reset(): void {
    this.state = 0;
    this.literal = '';
  }

  push(character: string): void {
    if (this.state === -1) return;
    if (this.state === -2) {
      this.literal += character;
      if (this.literal.length > 5) this.state = -1;
      return;
    }
    switch (this.state) {
      case 0:
        if (character === '-') this.state = 1;
        else if (character === '0') this.state = 2;
        else if (character >= '1' && character <= '9') this.state = 3;
        else if (character === 't' || character === 'f' || character === 'n') {
          this.state = -2;
          this.literal = character;
        } else this.state = -1;
        return;
      case 1:
        if (character === '0') this.state = 2;
        else if (character >= '1' && character <= '9') this.state = 3;
        else this.state = -1;
        return;
      case 2:
      case 3:
        if (this.state === 3 && character >= '0' && character <= '9') return;
        if (character === '.') this.state = 4;
        else if (character === 'e' || character === 'E') this.state = 6;
        else this.state = -1;
        return;
      case 4:
        if (character >= '0' && character <= '9') this.state = 5;
        else this.state = -1;
        return;
      case 5:
        if (character >= '0' && character <= '9') return;
        if (character === 'e' || character === 'E') this.state = 6;
        else this.state = -1;
        return;
      case 6:
        if (character === '+' || character === '-') this.state = 7;
        else if (character >= '0' && character <= '9') this.state = 8;
        else this.state = -1;
        return;
      case 7:
        if (character >= '0' && character <= '9') this.state = 8;
        else this.state = -1;
        return;
      case 8:
        if (character >= '0' && character <= '9') return;
        this.state = -1;
        return;
      default:
        this.state = -1;
    }
  }

  end(): boolean {
    if (this.state === -2)
      return (
        this.literal === 'true' ||
        this.literal === 'false' ||
        this.literal === 'null'
      );
    return (
      this.state === 2 ||
      this.state === 3 ||
      this.state === 5 ||
      this.state === 8
    );
  }
}

class JsonGrammar {
  private expect: Expect = 'value';
  private readonly frames = new FrameStack();
  private readonly scalar = new ScalarTokenValidator();
  private inScalar = false;
  private done = false;
  valid = true;

  private nextScopeId = 0;

  get scopeId(): number {
    return this.frames.topScope;
  }

  dispose(): Promise<void> {
    return this.frames.dispose();
  }
  get expectingKey(): boolean {
    return this.expect === 'key' || this.expect === 'firstKeyOrEnd';
  }
  get inValuePosition(): boolean {
    return this.expect === 'value' || this.expect === 'firstValueOrEnd';
  }

  private fail(): void {
    this.valid = false;
  }

  private endToken(): void {
    if (!this.inScalar) return;
    this.inScalar = false;
    if (!this.scalar.end()) {
      this.fail();
      return;
    }
    this.afterValue();
  }

  private afterValue(): void {
    if (this.frames.size === 0) {
      this.expect = 'afterValue';
      this.done = true;
      return;
    }
    this.expect = 'afterValue';
  }

  push(character: string): boolean {
    if (!this.valid) return false;
    const isWhitespace =
      character === ' ' ||
      character === '\t' ||
      character === '\n' ||
      character === '\r';
    if (this.inScalar) {
      if (/[-+.eE0-9a-z]/.test(character)) {
        this.scalar.push(character);
        return true;
      }
      this.endToken();
      if (!this.valid) return false;
    }
    if (isWhitespace) return true;
    if (this.done && this.frames.size === 0) {
      this.fail();
      return false;
    }
    switch (this.expect) {
      case 'value':
      case 'firstValueOrEnd': {
        if (character === '{') {
          this.nextScopeId += 1;
          this.frames.push('object', this.nextScopeId);
          this.expect = 'firstKeyOrEnd';
          return true;
        }
        if (character === '[') {
          this.frames.push('array', this.scopeId);
          this.expect = 'firstValueOrEnd';
          return true;
        }
        if (character === ']') {
          if (this.expect !== 'firstValueOrEnd') {
            this.fail();
            return false;
          }
          return this.closeBracket('array');
        }
        if (character === '"') return true;
        if (/[-0-9tfn]/.test(character)) {
          this.scalar.reset();
          this.scalar.push(character);
          this.inScalar = true;
          return true;
        }
        this.fail();
        return false;
      }
      case 'key':
      case 'firstKeyOrEnd': {
        if (character === '}') {
          if (this.expect !== 'firstKeyOrEnd') {
            this.fail();
            return false;
          }
          return this.closeBracket('object');
        }
        if (character === '"') return true;
        this.fail();
        return false;
      }
      case 'colon': {
        if (character !== ':') {
          this.fail();
          return false;
        }
        this.expect = 'value';
        return true;
      }
      case 'afterValue': {
        if (character === ',') {
          const top = this.frames.topKind;
          if (top === undefined) {
            this.fail();
            return false;
          }
          this.expect = top === 'object' ? 'key' : 'value';
          return true;
        }
        if (character === '}') return this.closeBracket('object');
        if (character === ']') return this.closeBracket('array');
        this.fail();
        return false;
      }
      default:
        this.fail();
        return false;
    }
  }

  private closeBracket(kind: 'object' | 'array'): boolean {
    const top = this.frames.topKind;
    this.frames.pop();
    if (top !== kind) {
      this.fail();
      return false;
    }
    this.afterValue();
    return true;
  }

  stringClosed(wasKey: boolean): void {
    if (!this.valid) return;
    if (wasKey) this.expect = 'colon';
    else this.afterValue();
  }

  end(): boolean {
    this.endToken();
    if (!this.valid) return false;
    if (this.frames.size !== 0) this.fail();
    if (!this.done) this.fail();
    return this.valid;
  }
}

class StringTokenGrammar {
  private escape = '';
  valid = true;

  push(character: string): void {
    if (!this.valid) return;
    if (this.escape !== '') {
      if (this.escape === '\\') {
        if ('"\\/bfnrt'.includes(character)) {
          this.escape = '';
          return;
        }
        if (character === 'u') {
          this.escape = '\\u';
          return;
        }
        this.valid = false;
        return;
      }
      if (!/[0-9a-fA-F]/.test(character)) {
        this.valid = false;
        return;
      }
      this.escape += character;
      if (this.escape.length === 6) this.escape = '';
      return;
    }
    if (character === '\\') {
      this.escape = '\\';
      return;
    }
    if (character < ' ') this.valid = false;
  }

  end(): boolean {
    if (this.escape !== '') this.valid = false;
    return this.valid;
  }
}

class TokenDecoder {
  private pending = '';

  constructor(
    private readonly onUnit: (decoded: string, serialized: string) => void,
  ) {}

  push(character: string): void {
    if (this.pending === '') {
      if (character === '\\') {
        this.pending = '\\';
        return;
      }
      this.onUnit(character, character);
      return;
    }
    this.pending += character;
    if (this.pending === '\\u') return;
    if (this.pending.startsWith('\\u')) {
      if (this.pending.length < 6) return;
      this.onUnit(
        String.fromCharCode(Number.parseInt(this.pending.slice(2), 16)),
        this.pending,
      );
      this.pending = '';
      return;
    }
    const simple: Record<string, string> = {
      '\\"': '"',
      '\\\\': '\\',
      '\\/': '/',
      '\\b': '\b',
      '\\f': '\f',
      '\\n': '\n',
      '\\r': '\r',
      '\\t': '\t',
    };
    this.onUnit(simple[this.pending] ?? this.pending.slice(1), this.pending);
    this.pending = '';
  }
}

const MAX_EXACT_KEY_CHARS = 1024 * 1024;

export const DEFAULT_EXACT_KEY_SET_CHARS = 8 * 1024 * 1024;

export const DEFAULT_TOKEN_SPILL_CHARS = 1024 * 1024;

const OUTPUT_RUN_CHARS = 64 * 1024;

async function inspect(
  source: RecordSource,
  index: KeyIdentityIndex,
): Promise<boolean> {
  const grammar = new JsonGrammar();
  let keyText: IdentityText | undefined;
  let keySettling: Promise<void> | undefined;
  try {
    let inString = false;
    let stringGrammar: StringTokenGrammar | undefined;
    let escape = false;
    let keyDecoder: TokenDecoder | undefined;
    let keyDigest: DigestState | undefined;
    let keyScope = 0;

    for await (const chunk of source.chunks()) {
      for (let at = 0; at < chunk.length; at += 1) {
        const character = chunk.charAt(at);
        if (inString) {
          if (escape) {
            escape = false;
            stringGrammar?.push(character);
            keyDecoder?.push(character);
            continue;
          }
          if (character === '\\') {
            escape = true;
            stringGrammar?.push(character);
            keyDecoder?.push(character);
            continue;
          }
          if (character === '"') {
            inString = false;
            if (stringGrammar && !stringGrammar.end()) return false;
            const wasKey = keyDecoder !== undefined;
            if (wasKey && keyDigest && keyText) {
              if (keySettling) await keySettling;
              keySettling = undefined;
              const closing = keyText;
              keyText = undefined;
              try {
                const settled = index.reserve(
                  keyScope,
                  keyDigest,
                  closing.text(),
                  closing.source(),
                );
                if (settled) await settled;
              } finally {
                await closing.dispose();
              }
            }
            keyDecoder = undefined;
            keyDigest = undefined;
            keyText = undefined;
            stringGrammar = undefined;
            grammar.stringClosed(wasKey);
            if (!grammar.valid) return false;
            continue;
          }
          stringGrammar?.push(character);
          keyDecoder?.push(character);
          if (keySettling) {
            await keySettling;
            keySettling = undefined;
          }
          continue;
        }
        if (
          character === '"' &&
          (grammar.expectingKey || grammar.inValuePosition)
        ) {
          const isKey = grammar.expectingKey;
          if (!grammar.push(character)) return false;
          inString = true;
          stringGrammar = new StringTokenGrammar();
          if (!isKey) {
            keyDecoder = undefined;
            continue;
          }
          keyScope = grammar.scopeId;
          const digest = digestStart();
          keyDigest = digest;
          const text = new IdentityText(
            MAX_EXACT_KEY_CHARS,
            DEFAULT_TOKEN_SPILL_CHARS,
          );
          keyText = text;
          keyDecoder = new TokenDecoder((decoded) => {
            for (let unit = 0; unit < decoded.length; unit += 1)
              digestPush(digest, decoded.charCodeAt(unit));
            keySettling = text.push(decoded) ?? keySettling;
          });
          continue;
        }
        if (!grammar.push(character)) return false;
      }
    }
    if (inString) return false;
    return grammar.end();
  } finally {
    const unfinished = keyText;
    const creating = keySettling;
    keyText = undefined;
    keySettling = undefined;
    try {
      if (creating) await creating.catch(() => undefined);
      if (unfinished) await unfinished.dispose();
    } finally {
      await grammar.dispose();
    }
  }
}

export async function redactRecordFromSource(
  source: RecordSource,
  secretValues: readonly string[],
  emit: (text: string) => void,
): Promise<boolean> {
  const values = Array.from(
    new Set(
      withJsonEscapedVariants(
        secretValues.filter((value) => value.length >= 6),
      ),
    ),
  ).sort((left, right) => right.length - left.length);
  const index = new KeyIdentityIndex(DEFAULT_EXACT_KEY_SET_CHARS);
  const grammar = new JsonGrammar();
  const keyToken = new TokenBuffer('key', DEFAULT_TOKEN_SPILL_CHARS);
  const numberToken = new TokenBuffer('number', DEFAULT_TOKEN_SPILL_CHARS);

  let pending: string[] = [];
  let pendingChars = 0;
  const flush = (final: boolean): void => {
    if (pendingChars === 0) return;
    let text = pending.join('');
    pending = [];
    pendingChars = 0;
    const last = text.charCodeAt(text.length - 1);
    if (!final && last >= 0xd800 && last <= 0xdbff) {
      pending = [text.slice(-1)];
      pendingChars = 1;
      text = text.slice(0, -1);
    }
    if (text.length > 0) emit(text);
  };
  const write = (text: string): void => {
    if (text.length === 0) return;
    pending.push(text);
    pendingChars += text.length;
    if (pendingChars >= OUTPUT_RUN_CHARS) flush(false);
  };

  try {
    if (!(await inspect(source, index))) return false;
    if (values.length === 0) {
      for await (const chunk of source.chunks()) emit(chunk);
      return true;
    }

    let inString = false;
    let escape = false;
    let isKey = false;
    let keyScope = 0;
    let inNumber = false;
    let matcher: OverlapMatcher | undefined;
    let decoder: TokenDecoder | undefined;

    const pushKey = (character: string): Promise<void> | undefined => {
      streamingRedactionWorkCounters.tokenChars += 1;
      return keyToken.push(character);
    };
    const pushNumber = (character: string): Promise<void> | undefined => {
      streamingRedactionWorkCounters.tokenChars += 1;
      return numberToken.push(character);
    };

    const replayThrough = async (
      buffer: TokenBuffer,
      into: TokenDecoder,
    ): Promise<void> => {
      for await (const piece of buffer.replay()) {
        streamingRedactionWorkCounters.replayedChars += piece.length;
        for (let unit = 0; unit < piece.length; unit += 1)
          into.push(piece.charAt(unit));
      }
    };

    const finishKey = async (): Promise<void> => {
      const digest = digestStart();
      const identity = new IdentityText(
        MAX_EXACT_KEY_CHARS,
        DEFAULT_TOKEN_SPILL_CHARS,
      );
      let identitySettling: Promise<void> | undefined;
      const identityMatcher = new OverlapMatcher(
        values,
        (text) => {
          for (let unit = 0; unit < text.length; unit += 1)
            digestPush(digest, text.charCodeAt(unit));
          identitySettling = identity.push(text) ?? identitySettling;
        },
        streamingRedactionWorkCounters,
      );
      const identityDecoder = new TokenDecoder((decoded) => {
        identityMatcher.push(decoded, decoded);
      });
      for await (const piece of keyToken.replay()) {
        streamingRedactionWorkCounters.replayedChars += piece.length;
        for (let unit = 0; unit < piece.length; unit += 1)
          identityDecoder.push(piece.charAt(unit));
        if (identitySettling) {
          await identitySettling;
          identitySettling = undefined;
        }
      }
      identityMatcher.end();
      if (identitySettling) await identitySettling;

      if (!identityMatcher.matchedAny) {
        await identity.dispose();
        write('"');
        for await (const piece of keyToken.replay()) write(piece);
        write('"');
        await keyToken.clear();
        return;
      }
      let suffix: number;
      try {
        const allocated = index.allocate(
          keyScope,
          digest,
          identity.text(),
          identity.source(),
        );
        suffix = typeof allocated === 'number' ? allocated : await allocated;
      } finally {
        await identity.dispose();
      }
      write('"');
      const outMatcher = new OverlapMatcher(
        values,
        write,
        streamingRedactionWorkCounters,
      );
      await replayThrough(
        keyToken,
        new TokenDecoder((decoded, serialized) => {
          outMatcher.push(decoded, serialized);
        }),
      );
      outMatcher.end();
      if (suffix > 0) write(`__${suffix}`);
      write('"');
      await keyToken.clear();
    };

    const finishNumber = async (): Promise<void> => {
      if (!inNumber) return;
      inNumber = false;
      const probe = new OverlapMatcher(
        values,
        () => undefined,
        streamingRedactionWorkCounters,
      );
      for await (const piece of numberToken.replay())
        for (let unit = 0; unit < piece.length; unit += 1)
          probe.push(piece.charAt(unit), piece.charAt(unit));
      probe.end();
      if (probe.matchedAny) write('"***"');
      else for await (const piece of numberToken.replay()) write(piece);
      await numberToken.clear();
    };

    for await (const chunk of source.chunks()) {
      for (let at = 0; at < chunk.length; at += 1) {
        const character = chunk.charAt(at);
        if (inString) {
          if (escape) {
            escape = false;
            if (isKey) {
              const settling = pushKey(character);
              if (settling) await settling;
            } else decoder?.push(character);
            continue;
          }
          if (character === '\\') {
            escape = true;
            if (isKey) {
              const settling = pushKey(character);
              if (settling) await settling;
            } else decoder?.push(character);
            continue;
          }
          if (character === '"') {
            inString = false;
            if (isKey) await finishKey();
            else {
              matcher?.end();
              matcher = undefined;
              write('"');
            }
            grammar.stringClosed(isKey);
            continue;
          }
          if (isKey) {
            const settling = pushKey(character);
            if (settling) await settling;
          } else decoder?.push(character);
          continue;
        }
        if (
          character === '"' &&
          (grammar.expectingKey || grammar.inValuePosition)
        ) {
          isKey = grammar.expectingKey;
          grammar.push(character);
          inString = true;
          if (isKey) {
            keyScope = grammar.scopeId;
          } else {
            write('"');
            matcher = new OverlapMatcher(
              values,
              write,
              streamingRedactionWorkCounters,
            );
            decoder = new TokenDecoder((decodedUnit, serializedUnit) => {
              matcher?.push(decodedUnit, serializedUnit);
            });
          }
          continue;
        }
        if (grammar.inValuePosition && !inNumber && /[-0-9]/.test(character)) {
          inNumber = true;
          const settling = pushNumber(character);
          if (settling) await settling;
          grammar.push(character);
          continue;
        }
        if (inNumber && /[-+.eE0-9]/.test(character)) {
          const settling = pushNumber(character);
          if (settling) await settling;
          grammar.push(character);
          continue;
        }
        await finishNumber();
        write(character);
        grammar.push(character);
      }
      flush(false);
    }
    await finishNumber();
    flush(true);
    return true;
  } catch (error) {
    try {
      flush(true);
    } catch {}
    throw error;
  } finally {
    await grammar.dispose();
    await keyToken.dispose();
    await numberToken.dispose();
    await index.dispose();
  }
}
