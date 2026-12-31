import { TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES } from '@canopy/protocol/terminal';

const SCROLLBACK_MAX_BYTES = 1024 * 1024;
export const SCROLLBACK_LINE_MAX_BYTES = 64 * 1024;

export function boundCloudTerminalScrollback(
  lines: readonly string[],
): string[] {
  const retained: string[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let remaining = SCROLLBACK_MAX_BYTES;
  for (
    let i = lines.length - 1;
    i >= Math.max(0, lines.length - TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES);
    i--
  ) {
    const budget = Math.min(remaining, SCROLLBACK_LINE_MAX_BYTES);
    const bytes = encoder.encode(lines[i].slice(-budget));
    let start = Math.max(0, bytes.length - budget);
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    const suffix = bytes.subarray(start);
    retained.push(decoder.decode(suffix));
    remaining -= suffix.length + 1;
    if (remaining <= 0) break;
  }
  return retained.reverse();
}

interface ScrollbackLine {
  text: string;
  bytes: number;
}

export class CloudTerminalScrollback {
  private readonly lines: ScrollbackLine[] = [];
  private readonly encoder = new TextEncoder();
  private head = 0;
  private count = 0;
  private bytes = 0;

  constructor(lines: readonly string[] = []) {
    for (const text of boundCloudTerminalScrollback(lines))
      this.push({ text, bytes: this.encoder.encode(text).length });
  }

  private dropHead(): void {
    this.bytes -= this.lines[this.head].bytes + 1;
    this.lines[this.head] = { text: '', bytes: 0 };
    this.head = (this.head + 1) % TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES;
    this.count--;
  }

  private push(line: ScrollbackLine): void {
    if (this.count === TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES) this.dropHead();
    const index =
      (this.head + this.count) % TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES;
    this.lines[index] = line;
    this.count++;
    this.bytes += line.bytes + 1;
    this.trim();
  }

  private trim(): void {
    while (this.bytes > SCROLLBACK_MAX_BYTES + 1) this.dropHead();
  }

  append(text: string): void {
    if (!text) return;
    if (!this.count) this.push({ text: '', bytes: 0 });
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) this.push({ text: '', bytes: 0 });
      const line =
        this.lines[
          (this.head + this.count - 1) % TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES
        ];
      this.bytes -= line.bytes;
      line.text += parts[i];
      line.bytes += this.encoder.encode(parts[i]).length;
      if (line.bytes > SCROLLBACK_LINE_MAX_BYTES) {
        line.text = boundCloudTerminalScrollback([line.text])[0];
        line.bytes = this.encoder.encode(line.text).length;
      }
      this.bytes += line.bytes;
      this.trim();
    }
  }

  snapshot(): string[] {
    return Array.from(
      { length: this.count },
      (_, i) =>
        this.lines[(this.head + i) % TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES]
          .text,
    );
  }
}
