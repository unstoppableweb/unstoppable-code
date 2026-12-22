/**
 * A piece at least this long, of which no more than 1/COPY_RATIO is still
 * held, is replaced by a copy of the part held. The text a redactor keeps
 * alive then stays within COPY_RATIO times what it holds, or a piece of
 * this length, while ordinary chunks are never copied.
 */
const COPY_FROM_LENGTH = 64 * 1024;
const COPY_RATIO = 16;

/** How many code units to rebuild a copy from at a time. */
const COPY_BATCH = 4096;

/**
 * A copy of `text` from `from`, built from its code units so that it shares
 * no storage with `text`.
 */
function copyString(text: string, from: number): string {
  let copy = '';
  const codes: number[] = [];
  for (let at = from; at < text.length; at += COPY_BATCH) {
    const end = Math.min(at + COPY_BATCH, text.length);
    codes.length = 0;
    for (let index = at; index < end; index += 1) {
      codes.push(text.charCodeAt(index));
    }
    copy += String.fromCharCode(...codes);
  }
  return copy;
}

/**
 * The text a streaming redactor has taken in but not yet released, kept as
 * the chunks it arrived in. Positions are stream offsets: every code unit
 * ever appended counts, released or not.
 *
 * A redactor holds back a carry as long as its longest form, which for a
 * key can run to thousands of code units, and releases about one chunk's
 * worth on each push. Kept as one string, every push would copy the whole
 * carry to drop that prefix; kept as chunks, releasing a prefix only moves
 * past the chunks it covers.
 */
export class HeldText {
  private pieces: string[] = [];
  /** Where each piece starts in the stream. */
  private pieceStarts: number[] = [];
  /** The first piece holding unreleased text. */
  private head = 0;
  private releasedTo = 0;
  private appendedTo = 0;

  /** Where the held text starts: everything before it was released. */
  get start(): number {
    return this.releasedTo;
  }

  /** Where the held text ends: everything appended so far. */
  get end(): number {
    return this.appendedTo;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    this.pieces.push(chunk);
    this.pieceStarts.push(this.appendedTo);
    this.appendedTo += chunk.length;
  }

  /** The held text from `from` to `to`; both lie in the held span. */
  slice(from: number, to: number): string {
    let output = '';
    let at = from;
    for (let index = this.locate(at); at < to; index += 1) {
      const piece = this.pieces[index] ?? '';
      const offset = at - (this.pieceStarts[index] ?? at);
      const take = Math.min(piece.length - offset, to - at);
      output +=
        offset === 0 && take === piece.length
          ? piece
          : piece.slice(offset, offset + take);
      at += take;
    }
    return output;
  }

  /** The code unit at `position`, which lies in the held span. */
  charCodeAt(position: number): number {
    const index = this.locate(position);
    return (this.pieces[index] ?? '').charCodeAt(
      position - (this.pieceStarts[index] ?? position),
    );
  }

  /** Releases the held text before `position`. */
  release(position: number): void {
    this.releasedTo = position;
    const { pieces, pieceStarts } = this;
    while (
      this.head < pieces.length &&
      (pieceStarts[this.head] ?? 0) + (pieces[this.head]?.length ?? 0) <=
        position
    ) {
      // Released text may hold a secret: keep no reference to it.
      pieces[this.head] = '';
      this.head += 1;
    }
    if (this.head === pieces.length) {
      this.pieces = [];
      this.pieceStarts = [];
      this.head = 0;
      return;
    }
    // A slice of a string can keep the whole string alive, so when only a
    // small part of a large piece is still held, hold a copy of that part
    // and let the rest of the piece go.
    const piece = pieces[this.head] ?? '';
    const offset = position - (pieceStarts[this.head] ?? position);
    if (
      piece.length >= COPY_FROM_LENGTH &&
      (piece.length - offset) * COPY_RATIO <= piece.length
    ) {
      pieces[this.head] = copyString(piece, offset);
      pieceStarts[this.head] = position;
    }
    // Drop released slots once they make up most of the arrays, so the
    // arrays stay proportional to the held text.
    if (this.head > 64 && this.head * 2 > pieces.length) {
      this.pieces = pieces.slice(this.head);
      this.pieceStarts = pieceStarts.slice(this.head);
      this.head = 0;
    }
  }

  /** Releases everything held. */
  clear(): void {
    this.pieces = [];
    this.pieceStarts = [];
    this.head = 0;
    this.releasedTo = this.appendedTo;
  }

  /** The index of the piece holding `position`. */
  private locate(position: number): number {
    const { pieceStarts } = this;
    let low = this.head;
    let high = pieceStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if ((pieceStarts[middle] ?? 0) <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  }
}
