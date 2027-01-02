const COPY_FROM_LENGTH = 64 * 1024;
const COPY_RATIO = 16;

const COPY_BATCH = 4096;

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

export class HeldText {
  private pieces: string[] = [];
  private pieceStarts: number[] = [];
  private head = 0;
  private releasedTo = 0;
  private appendedTo = 0;

  get start(): number {
    return this.releasedTo;
  }

  get end(): number {
    return this.appendedTo;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    this.pieces.push(chunk);
    this.pieceStarts.push(this.appendedTo);
    this.appendedTo += chunk.length;
  }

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

  charCodeAt(position: number): number {
    const index = this.locate(position);
    return (this.pieces[index] ?? '').charCodeAt(
      position - (this.pieceStarts[index] ?? position),
    );
  }

  release(position: number): void {
    this.releasedTo = position;
    const { pieces, pieceStarts } = this;
    while (
      this.head < pieces.length &&
      (pieceStarts[this.head] ?? 0) + (pieces[this.head]?.length ?? 0) <=
        position
    ) {
      pieces[this.head] = '';
      this.head += 1;
    }
    if (this.head === pieces.length) {
      this.pieces = [];
      this.pieceStarts = [];
      this.head = 0;
      return;
    }
    const piece = pieces[this.head] ?? '';
    const offset = position - (pieceStarts[this.head] ?? position);
    if (
      piece.length >= COPY_FROM_LENGTH &&
      (piece.length - offset) * COPY_RATIO <= piece.length
    ) {
      pieces[this.head] = copyString(piece, offset);
      pieceStarts[this.head] = position;
    }
    if (this.head > 64 && this.head * 2 > pieces.length) {
      this.pieces = pieces.slice(this.head);
      this.pieceStarts = pieceStarts.slice(this.head);
      this.head = 0;
    }
  }

  clear(): void {
    this.pieces = [];
    this.pieceStarts = [];
    this.head = 0;
    this.releasedTo = this.appendedTo;
  }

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
