const MiB = 1024 * 1024;
export const STREAM_BUDGET_BYTES = 16 * MiB;
export const CONNECTION_BUDGET_BYTES = 64 * MiB;
export const TERMINAL_RESERVATION_BYTES = 4_096;

const encoder = new TextEncoder();

export function encodedSize(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export class ByteBudget {
  private used = 0;

  constructor(private readonly limit: number) {}

  fits(bytes: number): boolean {
    return this.used + bytes <= this.limit;
  }

  adjust(bytes: number): void {
    this.used += bytes;
  }
}

export class StreamBudget {
  private used = 0;

  private constructor(private readonly connection: ByteBudget) {}

  static open(connection: ByteBudget): StreamBudget | undefined {
    const budget = new StreamBudget(connection);
    return budget.admit(TERMINAL_RESERVATION_BYTES) ? budget : undefined;
  }

  admit(bytes: number, freed = 0): boolean {
    const delta = bytes - freed;
    if (this.used + delta > STREAM_BUDGET_BYTES || !this.connection.fits(delta))
      return false;
    this.used += delta;
    this.connection.adjust(delta);
    return true;
  }

  release(bytes: number): void {
    this.used -= bytes;
    this.connection.adjust(-bytes);
  }
}
