import { StringDecoder } from 'node:string_decoder';
import { MergedSecretRedactor } from '@canopy/core-runtime/node/agent/secrets/merged-redactor';

export const RUN_WITH_SECRETS_OUTPUT_MAX_CHARS = 30_000;

export const RUN_WITH_SECRETS_RAW_MAX_CHARS = 1_000_000;

export const RUN_WITH_SECRETS_OUTPUT_WITHHELD_LONG =
  "[Output withheld: this chat's secrets changed while the command ran, and its output was too long to check again.]";

export const RUN_WITH_SECRETS_OUTPUT_WITHHELD_UNREADABLE =
  "[Output withheld: a secret this chat holds couldn't be read back to hide it.]";

function truncate(text: string): string {
  if (text.length <= RUN_WITH_SECRETS_OUTPUT_MAX_CHARS) return text;
  const half = RUN_WITH_SECRETS_OUTPUT_MAX_CHARS / 2;
  return `${text.slice(0, half)}\n\n[${text.length - RUN_WITH_SECRETS_OUTPUT_MAX_CHARS} characters of output truncated]\n\n${text.slice(text.length - half)}`;
}

export class RedactedOutput {
  private readonly decoder = new StringDecoder('utf8');
  private readonly redactor: MergedSecretRedactor;
  private head = '';
  private tail = '';
  private omitted = 0;
  private raw = '';
  private rawOverflowed = false;
  private finalRedactions: number | null = null;
  private readonly half = RUN_WITH_SECRETS_OUTPUT_MAX_CHARS / 2;

  constructor(
    private readonly groups: ReadonlyArray<Readonly<Record<string, string>>>,
  ) {
    this.redactor = new MergedSecretRedactor(groups);
  }

  get redactions(): number {
    return this.finalRedactions ?? this.redactor.redactions;
  }

  write(chunk: Buffer): void {
    this.take(this.decoder.write(chunk));
  }

  finish(fresh: ReadonlyArray<Readonly<Record<string, string>>> = []): string {
    this.take(this.decoder.end());
    this.keep(this.redactor.flush());
    const raw = this.raw;
    this.raw = '';
    if (fresh.length === 0) {
      if (this.omitted === 0) return this.head + this.tail;
      return `${this.head}\n\n[${this.omitted} characters of output truncated]\n\n${this.tail}`;
    }
    if (this.rawOverflowed) return RUN_WITH_SECRETS_OUTPUT_WITHHELD_LONG;
    const full = new MergedSecretRedactor([...this.groups, ...fresh]);
    const text = truncate(full.redact(raw));
    this.finalRedactions = full.redactions;
    return text;
  }

  private take(text: string): void {
    if (!text) return;
    if (!this.rawOverflowed) {
      this.raw += text;
      if (this.raw.length > RUN_WITH_SECRETS_RAW_MAX_CHARS) {
        this.raw = '';
        this.rawOverflowed = true;
      }
    }
    this.keep(this.redactor.push(text));
  }

  private keep(text: string): void {
    if (!text) return;
    let rest = text;
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    if (!rest) return;
    this.tail += rest;
    if (this.tail.length > this.half) {
      this.omitted += this.tail.length - this.half;
      this.tail = this.tail.slice(this.tail.length - this.half);
    }
  }
}
