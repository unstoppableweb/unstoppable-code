export interface OverlapMatcherCounters {
  charsScanned: number;
  windowCompactions: number;
  maxWindowChars: number;
  maxWindowParts: number;
}

export const overlapMatcherWorkCounters = { searchSteps: 0 };

export class OverlapMatcher {
  private buffer = '';
  private parts: string[] = [];
  private head = 0;
  private inMatch = false;
  matchedAny = false;
  private matchEnd = 0;
  private readonly maxLength: number;
  private readonly holdBack: number;
  private readonly prefixMatched: Int32Array;
  private readonly codes: Uint16Array[];
  private readonly failure: Int32Array[];
  private readonly startsValue = new Uint8Array(65_536);
  private inProgress = 0;
  private offset = 0;
  private pendingStart: number[] = [];
  private pendingEnd: number[] = [];
  private pendingHead = 0;

  constructor(
    private readonly values: readonly string[],
    private readonly emit: (text: string, consumed: number) => void,
    private readonly counters: OverlapMatcherCounters = {
      charsScanned: 0,
      windowCompactions: 0,
      maxWindowChars: 0,
      maxWindowParts: 0,
    },
    private readonly onDrop?: (consumed: number) => void,
  ) {
    this.maxLength = values.reduce(
      (longest, value) => Math.max(longest, value.length),
      0,
    );
    this.holdBack = Math.max(0, this.maxLength - 1);
    this.prefixMatched = new Int32Array(values.length);
    this.codes = values.map((value) => {
      const codes = new Uint16Array(value.length);
      for (let at = 0; at < value.length; at += 1)
        codes[at] = value.charCodeAt(at);
      return codes;
    });
    for (const codes of this.codes)
      if (codes.length > 0) this.startsValue[codes[0] ?? 0] = 1;
    this.failure = this.codes.map((codes) => {
      const table = new Int32Array(codes.length);
      let matched = 0;
      for (let at = 1; at < codes.length; at += 1) {
        while (matched > 0 && codes[at] !== codes[matched])
          matched = table[matched - 1] ?? 0;
        if (codes[at] === codes[matched]) matched += 1;
        table[at] = matched;
      }
      return table;
    });
  }

  private advancePrefixes(character: string): void {
    const code = character.charCodeAt(0);
    if (this.inProgress === 0 && this.startsValue[code] !== 1) return;
    const states = this.prefixMatched;
    let inProgress = 0;
    for (let index = 0; index < states.length; index += 1) {
      const codes = this.codes[index];
      const table = this.failure[index];
      if (codes === undefined || table === undefined || codes.length === 0)
        continue;
      let matched = states[index] ?? 0;
      if (matched === codes.length) matched = table[matched - 1] ?? 0;
      while (matched > 0 && codes[matched] !== code)
        matched = table[matched - 1] ?? 0;
      if (codes[matched] === code) matched += 1;
      states[index] = matched;
      if (matched > 0) inProgress += 1;
      if (matched === codes.length) this.record(codes.length);
    }
    overlapMatcherWorkCounters.searchSteps += states.length;
    this.inProgress = inProgress;
  }

  private record(length: number): void {
    const end = this.offset + this.buffer.length;
    const start = end - length;
    if (start < this.offset + this.head) return;
    const starts = this.pendingStart;
    const ends = this.pendingEnd;
    let at = starts.length;
    while (
      at > this.pendingHead &&
      ((starts[at - 1] ?? 0) > start ||
        ((starts[at - 1] ?? 0) === start && (ends[at - 1] ?? 0) < end))
    ) {
      at -= 1;
      overlapMatcherWorkCounters.searchSteps += 1;
    }
    starts.splice(at, 0, start);
    ends.splice(at, 0, end);
  }

  private skipReleased(): void {
    const head = this.offset + this.head;
    while (
      this.pendingHead < this.pendingStart.length &&
      (this.pendingStart[this.pendingHead] ?? 0) < head
    ) {
      this.pendingHead += 1;
      overlapMatcherWorkCounters.searchSteps += 1;
    }
    this.compactPending();
  }

  private compactPending(): void {
    if (this.pendingHead === 0) return;
    if (this.pendingHead === this.pendingStart.length) {
      this.pendingStart = [];
      this.pendingEnd = [];
      this.pendingHead = 0;
      return;
    }
    if (
      this.pendingHead < 1024 ||
      this.pendingHead * 2 < this.pendingStart.length
    )
      return;
    this.pendingStart = this.pendingStart.slice(this.pendingHead);
    this.pendingEnd = this.pendingEnd.slice(this.pendingHead);
    this.pendingHead = 0;
  }

  private earliestUnfinished(): number {
    let earliest = this.held;
    for (let index = 0; index < this.values.length; index += 1) {
      const matched = this.prefixMatched[index] ?? 0;
      if (matched > 0 && matched < (this.codes[index]?.length ?? 0))
        earliest = Math.min(earliest, this.held - matched);
    }
    return Math.max(0, earliest);
  }

  private get held(): number {
    return this.buffer.length - this.head;
  }

  push(decodedChar: string, serializedText: string): void {
    this.buffer += decodedChar;
    this.parts.push(serializedText);
    this.advancePrefixes(decodedChar);
    this.counters.charsScanned += 1;
    if (this.parts.length > this.counters.maxWindowParts)
      this.counters.maxWindowParts = this.parts.length;
    if (this.held > this.counters.maxWindowChars)
      this.counters.maxWindowChars = this.held;
    this.drain(false);
  }

  end(): void {
    this.drain(true);
  }

  extendLast(serializedText: string): boolean {
    const last = this.parts.length - 1;
    if (last < this.head) return false;
    this.parts[last] += serializedText;
    return true;
  }

  private static readonly COMPACT_AFTER = 4096;

  private compact(): void {
    if (this.head < OverlapMatcher.COMPACT_AFTER) return;
    this.counters.windowCompactions += 1;
    this.offset += this.head;
    this.buffer = this.buffer.slice(this.head);
    this.parts = this.parts.slice(this.head);
    this.head = 0;
  }

  private take(count: number): string {
    let text = '';
    const until = this.head + count;
    for (let at = this.head; at < until; at += 1) text += this.parts[at] ?? '';
    this.head = until;
    this.compact();
    return text;
  }

  private earliest(): { start: number; end: number } | undefined {
    this.skipReleased();
    if (this.pendingHead >= this.pendingStart.length) return undefined;
    const base = this.offset + this.head;
    return {
      start: (this.pendingStart[this.pendingHead] ?? 0) - base,
      end: (this.pendingEnd[this.pendingHead] ?? 0) - base,
    };
  }

  private drain(final: boolean): void {
    for (;;) {
      if (!this.inMatch) {
        const found = this.earliest();
        if (!found) {
          const releasable = final ? this.held : this.held - this.holdBack;
          if (releasable <= 0) return;
          this.emit(this.take(releasable), releasable);
          if (final) return;
          continue;
        }
        if (!final) {
          const unfinished = this.earliestUnfinished();
          if (unfinished < found.start) {
            if (unfinished > 0) this.emit(this.take(unfinished), unfinished);
            return;
          }
        }
        if (found.start > 0) this.emit(this.take(found.start), found.start);
        this.emit('***', 0);
        this.matchedAny = true;
        this.inMatch = true;
        this.matchEnd = found.end - found.start;
        continue;
      }
      const base = this.offset + this.head;
      while (
        this.pendingHead < this.pendingStart.length &&
        (this.pendingStart[this.pendingHead] ?? 0) - base < this.matchEnd
      ) {
        const end = (this.pendingEnd[this.pendingHead] ?? 0) - base;
        if (end > this.matchEnd) this.matchEnd = end;
        this.pendingHead += 1;
        overlapMatcherWorkCounters.searchSteps += 1;
      }
      this.compactPending();
      if (!final && this.held < this.matchEnd + this.maxLength - 1) {
        this.prune();
        return;
      }
      this.onDrop?.(this.matchEnd);
      this.head += this.matchEnd;
      this.compact();
      this.matchEnd = 0;
      this.inMatch = false;
      if (final) continue;
      if (this.held === 0) return;
    }
  }

  private prune(): void {
    const keepFrom = this.matchEnd - this.maxLength + 1;
    if (keepFrom <= 0) return;
    this.onDrop?.(keepFrom);
    this.head += keepFrom;
    this.matchEnd -= keepFrom;
    this.compact();
  }
}
