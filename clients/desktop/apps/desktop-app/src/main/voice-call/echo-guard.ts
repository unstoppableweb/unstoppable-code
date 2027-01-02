const TAIL_MS = 1_500;

export class EchoGuard {
  private readonly spoken = new Set<string>();
  private sequence: string[] = [];
  private speaking = false;
  private quietSince = Number.NEGATIVE_INFINITY;

  spoke(text: string, now: number): void {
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

  quiet(now: number): void {
    if (!this.speaking) return;
    this.speaking = false;
    this.quietSince = now;
  }

  isEcho(heard: string, now: number): boolean {
    if (!this.speaking && !this.inTail(now)) return false;
    const heardWords = words(heard);
    if (heardWords.length === 0) return true;
    const own = this.ownWords(heardWords);
    if (!own.some(Boolean)) return false;
    const rest = own.slice(leadingRun(own));
    return rest.filter((isOwn) => !isOwn).length < 2;
  }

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

  active(now: number): boolean {
    return this.speaking || this.inTail(now);
  }

  allOwnWords(heard: string, now: number): boolean {
    if (!this.active(now)) return false;
    const heardWords = words(heard);
    return heardWords.length > 0 && this.ownWords(heardWords).every(Boolean);
  }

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
    return now - this.quietSince <= TAIL_MS;
  }
}

const MAX_SEQUENCE = 400;
const SKIP = 3;

function sameWord(heard: string, said: string): boolean {
  return (
    heard === said ||
    (heard.length >= 4 &&
      said.length >= 4 &&
      heard.slice(0, 3) === said.slice(0, 3))
  );
}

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

function leadingRun(own: readonly boolean[]): number {
  let end = 0;
  let index = 0;
  while (index < own.length) {
    if (own[index]) {
      index += 1;
      end = index;
      continue;
    }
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
