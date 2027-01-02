import {
  allowlistedErrorCode,
  allowlistedErrorName,
} from './telemetry-error-details';
import type { AppDiagnosticRecord } from './service';

const IDENTIFIER_KEY =
  /(?:^|[a-z])(?:[Ww]orktree|[Cc]hat|[Tt]ab|[Ss]ession|[Ww]orkEntry|[Ee]ntry|[Ss]cope|[Pp]roject|[Ww]orkspace)(?:Id|Ids|Key|Keys)$/;

const IDENTIFIER_DIRECTORIES = [
  'workspaces',
  'worktrees\\.noindex',
  'worktrees',
  'worktree-data',
  'chat-storage-v2',
  'chat-storage-manifests',
  'chat-history',
  'chat-archives',
  'chat-journals',
  'chats',
  'summaries',
  'attachments',
  'script-runs',
  'plans',
  'detected-plans',
  'archived-containers',
];

const IDENTIFIER_SEGMENT = new RegExp(
  `([\\\\/])(${IDENTIFIER_DIRECTORIES.join('|')})([\\\\/])[^\\\\/\\s'"\`]+`,
  'g',
);

export const REDACTED_SEGMENT = '<redacted>';

const OPAQUE_KEY_FIELDS: ReadonlySet<string> = new Set([
  'chatTranscriptRewriteChatKey',
]);

export function isAppDiagnosticIdentifierKey(key: string): boolean {
  return IDENTIFIER_KEY.test(key) && !OPAQUE_KEY_FIELDS.has(key);
}

function redactIdentifierSegments(value: string): string {
  return value.replace(IDENTIFIER_SEGMENT, `$1$2$3${REDACTED_SEGMENT}`);
}

export function sanitizeAppDiagnosticRecord(
  record: AppDiagnosticRecord,
): AppDiagnosticRecord {
  let sanitized: AppDiagnosticRecord | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (isAppDiagnosticIdentifierKey(key)) {
      sanitized ??= { ...record };
      Reflect.deleteProperty(sanitized, key);
      continue;
    }
    if (typeof value !== 'string') continue;
    const redacted = redactIdentifierSegments(value);
    if (redacted === value) continue;
    sanitized ??= { ...record };
    Reflect.set(sanitized, key, redacted);
  }
  return sanitized ?? record;
}

export function describeErrorForAppDiagnostic(
  value: unknown,
  metadata: 'local' | 'bounded' = 'local',
): string {
  try {
    if (!(value instanceof Error)) return `non-error ${typeof value} value`;
    const rawCode: unknown = Reflect.get(value, 'code');
    const code =
      metadata === 'bounded' ? allowlistedErrorCode(rawCode) : rawCode;
    const name =
      metadata === 'bounded' ? allowlistedErrorName(value.name) : value.name;
    const head =
      typeof code === 'string' || typeof code === 'number'
        ? `${name} [${code}]`
        : name;
    const stack: unknown = value.stack;
    const frames = (typeof stack === 'string' ? stack : '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line));
    return [head, ...frames].join('\n');
  } catch {
    return `[unformattable ${typeof value}]`;
  }
}
