import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import type { WorkerPipelineTurnTextPart } from '@canopy/protocol/canopy-core';
import type { CodexPromptRunnerResult } from '../executor/types';
import { isAgentFailureMetadata } from '../executor/step-runner';

interface SecretForm {
  readonly text: string;
  readonly part: Exclude<WorkerPipelineTurnTextPart, string>;
}

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

export function turnSecretsByName(
  secretEnv: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(secretEnv).flatMap(([name, value]) =>
      runSecretRedactionValues(value).map((form, index) => [
        index === 0 ? name : `${name}#${String(index)}`,
        form,
      ]),
    ),
  );
}

function secretForms(
  secrets: Readonly<Record<string, string>>,
): readonly SecretForm[] {
  const forms = new Map<string, SecretForm>();
  const add = (text: string, part: SecretForm['part']): void => {
    if (text.length > 0 && !forms.has(text)) forms.set(text, { text, part });
  };
  const entries = Object.entries(secrets);
  for (const [secret, value] of entries) add(value, { secret });
  for (const [secret, value] of entries) {
    const once = jsonEscaped(value);
    add(once, { secret, escaped: 1 });
    add(jsonEscaped(once), { secret, escaped: 2 });
  }
  return [...forms.values()].sort(
    (left, right) => right.text.length - left.text.length,
  );
}

export function createTurnTextEncoder(
  secrets: Readonly<Record<string, string>>,
): (text: string) => WorkerPipelineTurnTextPart[] {
  const forms = secretForms(turnSecretsByName(secrets));
  return (text) => {
    const parts: WorkerPipelineTurnTextPart[] = [];
    const next = forms.map((form) => text.indexOf(form.text));
    let cursor = 0;
    for (;;) {
      let found: { readonly form: SecretForm; readonly at: number } | undefined;
      for (const [index, form] of forms.entries()) {
        let at = next[index] ?? -1;
        if (at !== -1 && at < cursor) {
          at = text.indexOf(form.text, cursor);
          next[index] = at;
        }
        if (at !== -1 && (found === undefined || at < found.at))
          found = { form, at };
      }
      if (found === undefined) break;
      if (found.at > cursor) parts.push(text.slice(cursor, found.at));
      parts.push(found.form.part);
      cursor = found.at + found.form.text.length;
    }
    if (cursor < text.length) parts.push(text.slice(cursor));
    return parts;
  };
}

export class UnknownTurnSecretError extends Error {
  constructor() {
    super('This step names a secret this workflow run does not hold.');
    this.name = 'UnknownTurnSecretError';
  }
}

export function decodeTurnText(
  parts: readonly WorkerPipelineTurnTextPart[],
  secrets: ReadonlyMap<string, string>,
): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      const value = secrets.get(part.secret);
      if (value === undefined) throw new UnknownTurnSecretError();
      let text = value;
      for (let level = 0; level < (part.escaped ?? 0); level += 1)
        text = jsonEscaped(text);
      return text;
    })
    .join('');
}

export type AppTurnRecord =
  | { readonly line: string }
  | { readonly result: CodexPromptRunnerResult }
  | { readonly error: string };

export function encodeAppTurnRecord(record: AppTurnRecord): string {
  return `${JSON.stringify(record)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTurnResult(value: unknown): value is CodexPromptRunnerResult {
  if (!isRecord(value) || typeof value.transcript !== 'string') return false;
  if (value.status === 'success')
    return (
      typeof value.sessionId === 'string' &&
      typeof value.rawText === 'string' &&
      isRecord(value.usage) &&
      (value.proposedPlan === undefined ||
        typeof value.proposedPlan === 'string')
    );
  return (
    (value.status === 'failure' || value.status === 'cancelled') &&
    isAgentFailureMetadata(value.failure, true)
  );
}

export function decodeAppTurnRecord(text: string): AppTurnRecord {
  const value: unknown = JSON.parse(text);
  if (isRecord(value)) {
    if (typeof value.line === 'string') return { line: value.line };
    if (typeof value.error === 'string') return { error: value.error };
    if (isTurnResult(value.result)) return { result: value.result };
  }
  throw new Error('The app sent an unreadable model turn.');
}
