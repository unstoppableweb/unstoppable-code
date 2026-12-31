import { redactSecrets } from '../value-redaction';

const MAX_AUTH_DIAGNOSTIC_DETAIL_LENGTH = 512;

export function toAuthDiagnosticDetail(raw: string): string {
  const redacted = redactSecrets(raw);
  return redacted.length > MAX_AUTH_DIAGNOSTIC_DETAIL_LENGTH
    ? `${redacted.slice(0, MAX_AUTH_DIAGNOSTIC_DETAIL_LENGTH - 1)}…`
    : redacted;
}
