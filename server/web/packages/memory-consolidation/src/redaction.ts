import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import {
  redactSecrets as redactSharedSecrets,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';

const MEMORY_SECRET_ASSIGNMENT_RULE = new RegExp(
  `(?=(?:${SECRET_ASSIGNMENT_KEYS_SOURCE})["']?[^\\S\\n]*[=:])(?<![a-z0-9])(${SECRET_ASSIGNMENT_KEYS_SOURCE})(["']?[^\\S\\n]*[=:]+[^\\S\\n]*)([^\\n]+)`,
  'gi',
);

const CREDENTIAL_URL_RULE =
  /(\b[a-z][a-z0-9+.-]*:\/\/(?:(?!<SECRET>)[^\s:/@"'])+:(?:(?!<SECRET>)[^\s:/@"'])+@[^\s"']+)|\b[a-z][a-z0-9+.-]{15,}/gi;

const MEMORY_REDACTION_PASSES: readonly ((text: string) => string)[] = [
  redactSharedSecrets,
  (text) =>
    text.replace(
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"']+/gi,
      '<CONNECTION_STRING>',
    ),
  (text) =>
    text.replace(CREDENTIAL_URL_RULE, (match, url: string | undefined) =>
      url === undefined ? match : '<CONNECTION_STRING>',
    ),
  (text) =>
    text.replace(
      /\b(?:(?:sk|pk|rk|csk)[-_][A-Za-z0-9_-]{10,}|xox[bapr]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_.-]{20,}|AKIA[A-Z0-9]{16}|gh[po]_[A-Za-z0-9]{20,})\b/g,
      '<API_KEY>',
    ),
  (text) =>
    text.replace(
      /(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*[0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g,
      '<SECRET>',
    ),
  (text) =>
    text.replace(
      MEMORY_SECRET_ASSIGNMENT_RULE,
      (match, key: string, separator: string, value: string): string => {
        if (/^["']?<[A-Za-z_-]+>["']?$/.test(value.trim())) return match;
        return `${key}${separator}<TOKEN>`;
      },
    ),
];

export function redactMemoryContent(text: string): string {
  return MEMORY_REDACTION_PASSES.reduce((current, pass) => pass(current), text);
}

export const MEMORY_SECRET_SCAN_MAX_CHARS = MEMORY_SYNC_LIMITS.documentMaxBytes;

export interface MemorySecretScanBudget {
  remainingMs: number;
  readonly now: () => number;
}

export function createMemorySecretScanBudget(
  ms = 5_000,
  now: () => number = () => performance.now(),
): MemorySecretScanBudget {
  return { remainingMs: ms, now };
}

export type MemorySecretScanResult = 'clean' | 'secret' | 'incomplete';

export function scanMemoryContentForSecrets(
  text: string,
  budget: MemorySecretScanBudget,
): MemorySecretScanResult {
  if (text.length > MEMORY_SECRET_SCAN_MAX_CHARS) return 'incomplete';
  let redacted = text;
  for (const pass of MEMORY_REDACTION_PASSES) {
    if (budget.remainingMs <= 0) return 'incomplete';
    const started = budget.now();
    redacted = pass(redacted);
    budget.remainingMs -= budget.now() - started;
  }
  return redacted === text ? 'clean' : 'secret';
}
