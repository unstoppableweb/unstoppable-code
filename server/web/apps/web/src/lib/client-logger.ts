'use client';

type ClientLogLevel = 'debug' | 'info' | 'warn' | 'error';
type ClientLogMeta = Record<string, unknown>;

export interface ClientLogger {
  debug(message: string, meta?: ClientLogMeta): void;
  info(message: string, meta?: ClientLogMeta): void;
  warn(message: string, meta?: ClientLogMeta): void;
  error(message: string, meta?: ClientLogMeta): void;
}

const REDACTED = '[REDACTED]';
// Mirrors the key, `code` and email rules of the server logger in
// packages/backend-logging/src/index.ts, which browser code cannot import.
// Change both together.
const SENSITIVE_KEY_PATTERN =
  /password|privatekey|authorization|cookie|(?:token|secret|apikey|session|email)$|^(?:to|recipients?)$/;
const ERROR_CODE_VALUE_PATTERN =
  /^(?:[A-Z][A-Z0-9]*(?:[_.:-][A-Z0-9]+)*|[a-z]+(?:[A-Z][a-z]+)*(?:[_.:-][a-z]+(?:[A-Z][a-z]+)*)*)$/;
const CODE_CONTEXT_PATTERN =
  /^(?:url|query|queryparams|searchparams|auth|oauth|authentication)$/i;
const EMAIL_PATTERN =
  /(?<![\w.%+-])([\w.%+-])[\w.%+-]*@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;

function isSensitiveKey(
  key: string,
  value: unknown,
  redactCodes = false,
): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized !== 'code') return SENSITIVE_KEY_PATTERN.test(normalized);
  // Request/auth contexts redact even codes shaped like error codes.
  if (redactCodes) return true;
  if (value === null || value === undefined) return false;
  if (typeof value === 'number' || typeof value === 'boolean') return false;
  return !(typeof value === 'string' && ERROR_CODE_VALUE_PATTERN.test(value));
}

function maskEmails(value: string): string {
  return value.replace(
    EMAIL_PATTERN,
    (_match, first: string, domain: string) => `${first}***@${domain}`,
  );
}

function sanitizeValue(value: unknown, redactCodes = false): unknown {
  if (typeof value === 'string') return maskEmails(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: maskEmails(value.message),
      stack: value.stack && maskEmails(value.stack),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, redactCodes));
  }

  if (typeof value === 'object' && value !== null) {
    const sanitized: ClientLogMeta = {};
    for (const [key, entryValue] of Object.entries(value)) {
      sanitized[key] = isSensitiveKey(key, entryValue, redactCodes)
        ? REDACTED
        : sanitizeValue(
            entryValue,
            redactCodes || CODE_CONTEXT_PATTERN.test(key),
          );
    }
    return sanitized;
  }

  return value;
}

function writeClientLog(
  level: ClientLogLevel,
  scope: string,
  message: string,
  meta?: ClientLogMeta,
): void {
  const method: (...args: unknown[]) => void = globalThis.console[level];
  if (meta) {
    method(`[${scope}] ${message}`, sanitizeValue(meta));
    return;
  }
  method(`[${scope}] ${message}`);
}

export function clientLoggerFor(scope: string): ClientLogger {
  return {
    debug(message, meta): void {
      writeClientLog('debug', scope, message, meta);
    },
    info(message, meta): void {
      writeClientLog('info', scope, message, meta);
    },
    warn(message, meta): void {
      writeClientLog('warn', scope, message, meta);
    },
    error(message, meta): void {
      writeClientLog('error', scope, message, meta);
    },
  };
}
