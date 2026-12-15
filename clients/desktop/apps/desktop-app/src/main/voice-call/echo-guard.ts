/**
 * Recognizes the call's own speech coming back through the microphone.
 *
 * Echo cancellation (the phone's, or Chromium's on the desktop) removes most
 * of what the speaker plays, but not all of it, and a laptop's speaker sits
 * right next to its microphone. Whatever the recognizer hears while the call
 * speaks, and for a short tail after, is checked against the words it just
 * said: mostly its own words means echo, which must neither interrupt the
 * call nor become the person's turn.
 */
export class EchoGuard {
  private readonly spoken = new Set<string>();
  /** The same words in the order they were said (bounded). */
  private sequence: string[] = [];
  private speaking = false;
  private quietSince = Number.NEGATIVE_INFINITY;

  constructor(
    /** How long after speech stops its echo may still arrive. */
    private readonly tailMs = 1_500,
  ) {}

  /** The call started speaking `text`. */
  spoke(text: string, now: number): void {
    // Words from speech whose echo can no longer arrive are forgotten.
    if (!this.speaking && !this.inTail(now)) {
      this.spoken.clear();
      this.sequence = [];
    }
    this.speaking = true;
    for (const word of words(text)) {
      this.spoken.add(word);
      this.sequence.push(word);
    }
    if (this.sequence.length > MAX_SEQUENCE)
      this.sequence = this.sequence.slice(-MAX_SEQUENCE);
  }

  /** The call stopped speaking (finished, interrupted or flushed). */
  quiet(now: number): void {
    if (!this.speaking) return;
    this.speaking = false;
    this.quietSince = now;
  }

  /**
   * Whether `heard` is most likely the call's own speech. Echo comes first
   * in a recognized phrase and the person's interruption last, so the
   * call's words are skipped from the start; if two or more words of the
   * person's own remain, it is the person, even over the call's voice.
   */
  isEcho(heard: string, now: number): boolean {
    if (!this.speaking && !this.inTail(now)) return false;
    const heardWords = words(heard);
    // Fragments without a real word ("y i") are never the person's turn.
    if (heardWords.length === 0) return true;
    const own = this.ownWords(heardWords);
    if (!own.some(Boolean)) return false;
    const rest = own.slice(leadingRun(own));
    return rest.filter((isOwn) => !isOwn).length < 2;
  }

  /**
   * The person's words in an utterance that began while the call spoke:
   * the recognizer hears the call's own voice first, so the utterance starts
   * with that echo ("two plus two is four, stop, tell me a joke"), which is
   * dropped. The heard words are lined up with what the call said, in
   * order; the echo ends where they stop following it, so a person who
   * repeats the call's words ("should I go ahead" ... "yes, go ahead") keeps
   * them.
   */
  withoutLeadingEcho(heard: string): string {
    const tokens = heard.trim().split(/\s+/u);
    const real: { index: number; word: string }[] = [];
    tokens.forEach((token, index) => {
      const word = words(token)[0];
      if (word !== undefined) real.push({ index, word });
    });
    const end = echoEnd(
      real.map((entry) => entry.word),
      this.sequence,
    );
    if (end === 0) return tokens.join(' ');
    const lastEcho = real[end - 1];
    return lastEcho ? tokens.slice(lastEcho.index + 1).join(' ') : '';
  }

  /** Whether the call is speaking, or its echo may still arrive. */
  active(now: number): boolean {
    return this.speaking || this.inTail(now);
  }

  /** Whether every word heard is one the call just said. */
  allOwnWords(heard: string, now: number): boolean {
    if (!this.active(now)) return false;
    const heardWords = words(heard);
    return heardWords.length > 0 && this.ownWords(heardWords).every(Boolean);
  }

  /**
   * Which heard words the call said. Misheard echo keeps a word's start
   * ("summer" for "summarize", "device" for "development"), and a partial's
   * last word may be cut off ("he" of "here").
   */
  private ownWords(heard: readonly string[]): boolean[] {
    const spoken = [...this.spoken];
    const last = heard.length - 1;
    return heard.map(
      (word, index) =>
        this.spoken.has(word) ||
        (index === last && spoken.some((said) => said.startsWith(word))) ||
        (word.length >= 4 &&
          spoken.some(
            (said) => said.length >= 4 && said.slice(0, 3) === word.slice(0, 3),
          )),
    );
  }

  private inTail(now: number): boolean {
    return now - this.quietSince <= this.tailMs;
  }
}

/** The most recent words of the call's speech kept for alignment. */
const MAX_SEQUENCE = 400;
/** How many said words echo recognition may skip between two heard ones. */
const SKIP = 3;

function sameWord(heard: string, said: string): boolean {
  return (
    heard === said ||
    (heard.length >= 4 &&
      said.length >= 4 &&
      heard.slice(0, 3) === said.slice(0, 3))
  );
}

/** The next said word at or after `from` (within SKIP) that `heard` matches. */
function nextMatch(
  heard: string,
  said: readonly string[],
  from: number,
  skip = SKIP,
): number {
  for (let at = from; at < Math.min(said.length, from + skip); at += 1)
    if (sameWord(heard, said[at] ?? '')) return at;
  return -1;
}

/**
 * Whether two heard words matched to said ones are enough to call what
 * follows echo: both heard exactly, or one heard exactly with four letters or
 * more. A short common word plus a shared prefix is not ("the development"
 * for "the developer" is a person who said different words).
 */
function strongAnchor(
  first: string,
  firstSaid: string,
  second: string,
  secondSaid: string,
): boolean {
  const exactFirst = first === firstSaid;
  const exactSecond = second === secondSaid;
  return (
    (exactFirst && exactSecond) ||
    (exactFirst && first.length >= 4) ||
    (exactSecond && second.length >= 4)
  );
}

/**
 * How many leading heard words are the call's echo: they must line up with
 * the said words in order (anchored by two in a row, after at most two
 * misheard words), skipping a few said words the recognizer missed, and up
 * to two misheard words when the next two heard words line up again.
 */
function echoEnd(heard: readonly string[], said: readonly string[]): number {
  for (let start = 0; start <= 2 && start + 1 < heard.length; start += 1) {
    for (let anchor = 0; anchor < said.length; anchor += 1) {
      if (!sameWord(heard[start] ?? '', said[anchor] ?? '')) continue;
      const second = nextMatch(heard[start + 1] ?? '', said, anchor + 1);
      if (second < 0) continue;
      if (
        !strongAnchor(
          heard[start] ?? '',
          said[anchor] ?? '',
          heard[start + 1] ?? '',
          said[second] ?? '',
        )
      )
        continue;
      return alignFrom(heard, said, start + 2, second);
    }
  }
  return 0;
}

function alignFrom(
  heard: readonly string[],
  said: readonly string[],
  from: number,
  matchedAt: number,
): number {
  let position = from;
  let cursor = matchedAt;
  let end = from;
  while (position < heard.length) {
    const at = nextMatch(heard[position] ?? '', said, cursor + 1);
    if (at >= 0) {
      cursor = at;
      position += 1;
      end = position;
      continue;
    }
    const bridged = [1, 2].find((width) => {
      const first = nextMatch(
        heard[position + width] ?? '',
        said,
        cursor + 1,
        SKIP + width,
      );
      return (
        first >= 0 &&
        position + width + 1 < heard.length &&
        nextMatch(heard[position + width + 1] ?? '', said, first + 1) >= 0
      );
    });
    if (bridged === undefined) break;
    position += bridged;
  }
  return end;
}

/**
 * Where a leading run of the call's words ends. Recognition mishears echo
 * ("two place two" for "two plus two", "summer eyes" for "summarize"), so up
 * to two unfamiliar words stay in the run when two of the call's words
 * follow them.
 */
function leadingRun(own: readonly boolean[]): number {
  let end = 0;
  let index = 0;
  while (index < own.length) {
    if (own[index]) {
      index += 1;
      end = index;
      continue;
    }
    // A run has to start with the call's own words to be echo at all.
    if (end === 0) break;
    const bridged = [1, 2].find(
      (width) =>
        own.slice(index, index + width).length === width &&
        own[index + width] === true &&
        own[index + width + 1] === true,
    );
    if (bridged === undefined) break;
    index += bridged;
  }
  return end;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/u)
    .filter((word) => word.length >= 2);
}
