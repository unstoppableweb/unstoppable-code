const SPARE_ROOM_DIVISOR = 4;

export class TerminalReplayWindow {
  private storage: Buffer = Buffer.alloc(0);

  private from = 0;

  private to = 0;

  private end = 0;

  public constructor(
    public readonly capacity: number,
    initial: Buffer = Buffer.alloc(0),
  ) {
    this.append(initial);
  }

  public get endOffset(): number {
    return this.end;
  }

  public get startOffset(): number {
    return this.end - (this.to - this.from);
  }

  public append(chunk: Buffer): void {
    this.end += chunk.length;
    const added = chunk.subarray(Math.max(0, chunk.length - this.capacity));
    if (this.to + added.length > this.storage.length)
      this.makeRoom(added.length);
    this.storage.set(added, this.to);
    this.to += added.length;
    this.from = Math.max(this.from, this.to - this.capacity);
  }

  private makeRoom(incoming: number): void {
    const kept = Math.min(this.to - this.from, this.capacity - incoming);
    const needed = kept + incoming;
    const limit = this.capacity + Math.ceil(this.capacity / SPARE_ROOM_DIVISOR);
    const next = Buffer.allocUnsafeSlow(Math.min(limit, needed * 2));
    this.storage.copy(next, 0, this.to - kept, this.to);
    this.storage = next;
    this.from = 0;
    this.to = kept;
  }

  public snapshot(): Buffer {
    return this.storage.subarray(this.from, this.to);
  }

  public slice(from: number, to: number): Buffer | null {
    const start = this.startOffset;
    if (from < start || to > this.end || to < from) return null;
    return this.storage.subarray(
      this.from + from - start,
      this.from + to - start,
    );
  }

  public text(): string {
    return this.storage.toString('utf8', this.from, this.to);
  }
}
