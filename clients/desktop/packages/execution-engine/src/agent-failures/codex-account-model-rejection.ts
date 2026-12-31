import type { CodexAccountModelAccessFailureKind } from '@canopy/protocol/auth-recovery';

export interface CodexAccountModelRejection {
  kind: CodexAccountModelAccessFailureKind;
  model: string;
}

const MODEL_UNSUPPORTED_PATTERN =
  /The '([^']+)' model is not supported when using Codex with a ChatGPT account/;

const TOLERATED_ERROR_INFO = new Set(['badRequest', 'other', 'modelNotFound']);

const HTTP_STATUS_ERROR_INFO = new Set([
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
]);

function isToleratedErrorInfo(info: unknown, variant: string): boolean {
  if (TOLERATED_ERROR_INFO.has(variant)) return true;
  if (!HTTP_STATUS_ERROR_INFO.has(variant) || !isRecord(info)) return false;
  const detail = info[variant];
  const status = isRecord(detail) ? detail.httpStatusCode : undefined;
  return status === 400 || status === null || status === undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorInfoVariant(info: unknown): string | undefined {
  if (info === undefined || info === null) return undefined;
  if (typeof info === 'string') return info;
  if (isRecord(info)) return Object.keys(info)[0];
  return '';
}

function providerMessage(raw: string): string {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  if (start < 0) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start));
    const body = isRecord(parsed) ? parsed : undefined;
    const nested = isRecord(body?.error) ? body.error.message : undefined;
    const message = [nested, body?.error, body?.detail, body?.message].find(
      (value): value is string =>
        typeof value === 'string' && value.trim().length > 0,
    );
    return message?.trim() ?? trimmed;
  } catch {
    return trimmed;
  }
}

export function classifyCodexAccountModelRejection(
  error: string | undefined,
  codexErrorInfo?: unknown,
): CodexAccountModelRejection | null {
  if (!error) return null;
  const variant = errorInfoVariant(codexErrorInfo);
  if (variant !== undefined && !isToleratedErrorInfo(codexErrorInfo, variant)) {
    return null;
  }
  const model = MODEL_UNSUPPORTED_PATTERN.exec(providerMessage(error))?.[1];
  return model ? { kind: 'model_unsupported', model } : null;
}
