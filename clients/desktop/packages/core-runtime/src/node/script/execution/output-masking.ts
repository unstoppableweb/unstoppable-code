import { StringDecoder } from 'node:string_decoder';
import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import type { WorkerScriptOutputSecrets } from '@canopy/protocol/canopy-core';
import { addSecretToGroups, hideCutSecretText } from '../../agent/secrets';
import {
  CompiledSecretGroups,
  MergedSecretRedactor,
} from '../../agent/secrets/merged-redactor';
import { isRecord } from '../../type-guards';

export const SCRIPT_OUTPUT_WITHHELD =
  "[Output hidden: your saved secrets couldn't be read, so this output couldn't be checked for them.]";

const LONGEST_NAME = 64;

export interface ScriptOutputStreamMask {
  write(chunk: Buffer): Buffer;
  end(cut: boolean): Buffer;
}

export interface ScriptOutputMask {
  stream(): ScriptOutputStreamMask;
  text(text: string): string;
}

type SecretGroups = ReadonlyArray<Readonly<Record<string, string>>>;

function withheldOutput(): ScriptOutputMask {
  let told = false;
  return {
    stream: () => ({
      write: (chunk): Buffer => {
        if (told || chunk.length === 0) return Buffer.alloc(0);
        told = true;
        return Buffer.from(`${SCRIPT_OUTPUT_WITHHELD}\n`);
      },
      end: () => Buffer.alloc(0),
    }),
    text: (text) => (text === '' ? text : SCRIPT_OUTPUT_WITHHELD),
  };
}

function withoutCutSecret(text: string, groups: SecretGroups): string {
  const shown = hideCutSecretText({ text, truncated: true }, groups);
  return isRecord(shown) && typeof shown.text === 'string'
    ? shown.text
    : SCRIPT_OUTPUT_WITHHELD;
}

class MaskedStream implements ScriptOutputStreamMask {
  private readonly decoder = new StringDecoder('utf8');
  private readonly redactor: MergedSecretRedactor;
  private readonly longest: number;
  private open = '';
  private ended = false;

  constructor(
    compiled: CompiledSecretGroups,
    private readonly groups: SecretGroups,
    private readonly multiline: readonly string[],
  ) {
    this.redactor = new MergedSecretRedactor(compiled);
    this.longest = Math.max(0, ...multiline.map((value) => value.length));
  }

  write(chunk: Buffer): Buffer {
    return this.ended
      ? Buffer.alloc(0)
      : Buffer.from(this.mask(this.decoder.write(chunk)));
  }

  end(cut: boolean): Buffer {
    if (this.ended) return Buffer.alloc(0);
    this.ended = true;
    const rest = this.redactor.push(this.decoder.end()) + this.redactor.flush();
    return Buffer.from(cut ? withoutCutSecret(rest, this.groups) : rest);
  }

  private mask(text: string): string {
    const lineEnd = text.lastIndexOf('\n') + 1;
    if (lineEnd === 0 || this.mayHoldSecretAcross(text, lineEnd)) {
      this.keepOpen(this.open + text);
      return this.redactor.push(text);
    }
    const rest = text.slice(lineEnd);
    this.keepOpen(rest);
    return (
      this.redactor.push(text.slice(0, lineEnd)) +
      this.redactor.flush() +
      this.redactor.push(rest)
    );
  }

  private keepOpen(text: string): void {
    this.open = text.slice(Math.max(0, text.length - this.longest));
  }

  private mayHoldSecretAcross(text: string, lineEnd: number): boolean {
    const shown = this.open + text;
    const cut = this.open.length + lineEnd;
    return this.multiline.some((value) => {
      const firstLine = value.slice(0, value.indexOf('\n') + 1);
      let at = shown.indexOf(firstLine, Math.max(0, cut - value.length + 1));
      while (at !== -1 && at + firstLine.length <= cut) {
        if (value.startsWith(shown.slice(at, at + value.length))) return true;
        at = shown.indexOf(firstLine, at + 1);
      }
      return false;
    });
  }
}

function formsOf(value: string): ReadonlySet<string> {
  const forms = [value, value.trim()];
  return new Set([
    ...forms,
    ...forms.map((form) => form.replace(/\r?\n/g, '\r\n')),
  ]);
}

export function createScriptOutputMask(
  secrets: WorkerScriptOutputSecrets,
): ScriptOutputMask | undefined {
  if (secrets.state === 'unreadable') return withheldOutput();
  const groups: Array<Record<string, string>> = [];
  for (const { name, value } of secrets.values)
    for (const form of formsOf(value))
      if (form.length >= AGENT_SECRET_REDACTION_MIN_LENGTH)
        addSecretToGroups(
          groups,
          name.toUpperCase().slice(0, LONGEST_NAME),
          form,
        );
  if (groups.length === 0) return undefined;
  const compiled = new CompiledSecretGroups(groups);
  const multiline = groups.flatMap((group) =>
    Object.values(group).filter((value) => value.includes('\n')),
  );
  return {
    stream: () => new MaskedStream(compiled, groups, multiline),
    text: (text) => new MergedSecretRedactor(compiled).redact(text),
  };
}
