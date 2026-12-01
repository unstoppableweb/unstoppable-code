import { LoggingWinston } from '@google-cloud/logging-winston';
import * as winston from 'winston';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type LogMeta = Record<string, unknown>;

export interface BackendLogger {
  debug(message: string, meta?: LogMeta): void;
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
  child(meta: LogMeta): BackendLogger;
}

export interface BackendLoggerDefaults {
  appType: string;
  service: string;
}

export interface BackendLoggerOptions {
  defaults: BackendLoggerDefaults;
  environment?: NodeJS.ProcessEnv;
  transports?: winston.transport[];
}

interface LoggerConfig {
  appType: string;
  appVersion: string;
  commitSha: string;
  consoleEnabled: boolean;
  environment: string;
  gcpProjectId: string | undefined;
  gcpTransportEnabled: boolean;
  level: LogLevel;
  redirectGcpToStdout: boolean;
  service: string;
}

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 8;
// Keys compare lowercased with non-alphanumerics removed (`x-api-key` reads
// `xapikey`). Credential words that never name a safe field match anywhere;
// the rest match at the end, which keeps ids and counters such as `sessionId`,
// `apiKeyId`, `inputTokens` and `tokenHash`. Recipients and email keys hold
// personal data. apps/web/src/lib/client-logger.ts mirrors these rules.
const SENSITIVE_KEY_PATTERN =
  /password|privatekey|authorization|cookie|(?:token|secret|apikey|session|email)$|^(?:to|recipients?)$/;
// A bare `code` is kept when it reads as an error code (`CORE_NOT_FOUND`,
// `P2002`, `core.chat.notFound`, `worktree_not_found`, a number) and redacted
// otherwise: OAuth authorization codes are random (`e72e16c7e42f292c6912`,
// `4/0AX4...`), so digits among lowercase letters or slashes rule them out.
const ERROR_CODE_VALUE_PATTERN =
  /^(?:[A-Z][A-Z0-9]*(?:[_.:-][A-Z0-9]+)*|[a-z]+(?:[A-Z][a-z]+)*(?:[_.:-][a-z]+(?:[A-Z][a-z]+)*)*)$/;
// Authorization codes can have the same shape as error codes. Request/auth
// containers always redact them, including in nested objects and arrays.
const CODE_CONTEXT_PATTERN =
  /^(?:url|query|queryparams|searchparams|auth|oauth|authentication)$/i;
// The lookbehind starts a match only at the start of a local part, so a long
// local part is masked whole and the scan stays linear.
const EMAIL_PATTERN =
  /(?<![\w.%+-])([\w.%+-])[\w.%+-]*@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
// A V8 frame line (`    at fn (file:1:2)`, `    at new Promise (<anonymous>)`).
// The location suffix keeps message lines such as `  at least 8 characters`
// out.
const STACK_FRAME_LINE_PATTERN =
  /^\s+at .*(?::\d+:\d+\)?|\((?:native|<anonymous>|index \d+)\))$/;
const PRISMA_ERROR_NAME_PATTERN = /^PrismaClient[A-Za-z]*Error$/;
const PRISMA_CODE_PATTERN = /^P\d{4}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]{0,63}$/;
const SAFE_ERROR_META_KEY_PATTERN =
  /^(column(?:_name)?|field(?:_name)?|fields|model(?:Name)?|constraint|index|kind|table|target|type)$/i;

function readBooleanEnv(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback = false,
): boolean {
  const value = environment[name]?.trim().toLowerCase();
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

function readLogLevel(environment: NodeJS.ProcessEnv): LogLevel {
  const value = environment.LOGGER_LEVEL?.trim().toLowerCase();
  if (
    value === 'debug' ||
    value === 'info' ||
    value === 'warn' ||
    value === 'error'
  ) {
    return value;
  }
  return 'info';
}

function readLoggerConfig(
  environment: NodeJS.ProcessEnv,
  defaults: BackendLoggerDefaults,
): LoggerConfig {
  const service = environment.LOGGER_SERVICE?.trim() || defaults.service;
  const deploymentEnvironment =
    environment.LOGGER_ENV?.trim() ||
    environment.NODE_ENV?.trim() ||
    'development';
  const commitSha = environment.COMMIT_SHA?.trim() || 'no-commit-sha';
  return {
    appType: environment.APP_TYPE?.trim() || defaults.appType,
    appVersion:
      environment.APP_VERSION?.trim() ||
      `${service}-${deploymentEnvironment}-${commitSha}`,
    commitSha,
    consoleEnabled: readBooleanEnv(
      environment,
      'LOGGER_CONSOLE_ENABLED',
      environment.NODE_ENV !== 'test' &&
        !readBooleanEnv(environment, 'LOGGER_GCP_TRANSPORT'),
    ),
    environment: deploymentEnvironment,
    gcpProjectId:
      environment.LOGGER_GCP_PROJECT_ID?.trim() ||
      environment.GOOGLE_CLOUD_PROJECT?.trim() ||
      environment.GCP_PROJECT?.trim() ||
      undefined,
    gcpTransportEnabled: readBooleanEnv(environment, 'LOGGER_GCP_TRANSPORT'),
    level: readLogLevel(environment),
    redirectGcpToStdout: readBooleanEnv(
      environment,
      'LOGGER_GCP_TRANSPORT_REDIRECT_TO_STDOUT',
      true,
    ),
    service,
  };
}

function isErrorLike(value: unknown): value is Error {
  if (value instanceof Error) return true;
  if (typeof value !== 'object' || value === null) return false;
  return (
    'name' in value &&
    typeof value.name === 'string' &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

function isErrorCodeValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  return typeof value === 'string' && ERROR_CODE_VALUE_PATTERN.test(value);
}

function isSensitiveKey(
  key: string,
  value: unknown,
  redactCodes = false,
): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === 'code') return redactCodes || !isErrorCodeValue(value);
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

/** Mask email-like substrings: `ada@example.com` → `a***@example.com`. */
function maskEmails(value: string): string {
  return value.replace(
    EMAIL_PATTERN,
    (_match, first: string, domain: string) => `${first}***@${domain}`,
  );
}

/**
 * Keep only the V8 frame lines of a stack. `Error.stack` starts with
 * `Name: message` (just `Name` for an empty message), and a multi-line message
 * can hold frame-shaped lines, so frames are read only after that header.
 * When the message is no longer in the stack (it changed after the stack was
 * formatted), the header's end is unknown and no stack is kept.
 */
function stackFramesOnly(error: object): string | undefined {
  const stack: unknown = Reflect.get(error, 'stack');
  if (typeof stack !== 'string') return undefined;
  const message: unknown = Reflect.get(error, 'message');
  let body: string;
  if (typeof message === 'string' && message !== '') {
    const start = stack.indexOf(message);
    if (start === -1) return undefined;
    body = stack.slice(start + message.length);
  } else {
    const newline = stack.indexOf('\n');
    body = newline === -1 ? '' : stack.slice(newline + 1);
  }
  const frames = body
    .split('\n')
    .filter((line) => STACK_FRAME_LINE_PATTERN.test(line));
  return frames.length > 0 ? maskEmails(frames.join('\n')) : undefined;
}

/** Prisma errors by name or by any class in the prototype chain. */
function isPrismaError(error: object): boolean {
  const name: unknown = Reflect.get(error, 'name');
  if (typeof name === 'string' && PRISMA_ERROR_NAME_PATTERN.test(name)) {
    return true;
  }
  for (
    let prototype: unknown = Object.getPrototypeOf(error);
    typeof prototype === 'object' && prototype !== null;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    const constructor: unknown = Reflect.get(prototype, 'constructor');
    if (
      typeof constructor === 'function' &&
      PRISMA_ERROR_NAME_PATTERN.test(constructor.name)
    ) {
      return true;
    }
  }
  return false;
}

/** `P2002`, or `P1001` from an initialization error's `errorCode`. */
function prismaCodeOf(error: object): string | undefined {
  for (const key of ['code', 'errorCode']) {
    const value: unknown = Reflect.get(error, key);
    if (typeof value === 'string' && PRISMA_CODE_PATTERN.test(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * A message-free summary of a Prisma error: class, Prisma code, model,
 * operation and client version. Prisma messages print the failing call with
 * its argument values, so the message itself is never kept. The operation is
 * read from the "Invalid `prisma.user.create()` invocation" header only.
 */
function prismaErrorSummary(error: Error): string {
  const parts = [error.name];
  const code = prismaCodeOf(error);
  if (code !== undefined) parts.push(`code=${code}`);
  // `prisma.user.create()`, or the quoted source call (`tx.user.create()`);
  // `$` operations such as `prisma.$queryRaw()` have no model.
  const header = /`([^`\n]{1,200})` invocation/.exec(error.message)?.[1];
  const call = /([\w$.]+)\(\)?$/.exec(header?.trim() ?? '')?.[1]?.split('.');
  const operation = call?.[call.length - 1];
  const meta: unknown = Reflect.get(error, 'meta');
  const metaModel: unknown =
    typeof meta === 'object' && meta !== null
      ? Reflect.get(meta, 'modelName')
      : undefined;
  const model =
    typeof metaModel === 'string'
      ? metaModel
      : call !== undefined && call.length >= 3 && !operation?.startsWith('$')
        ? call[call.length - 2]
        : undefined;
  if (model !== undefined && IDENTIFIER_PATTERN.test(model)) {
    parts.push(`model=${model}`);
  }
  if (operation !== undefined && IDENTIFIER_PATTERN.test(operation)) {
    parts.push(`operation=${operation}`);
  }
  const clientVersion: unknown = Reflect.get(error, 'clientVersion');
  if (
    typeof clientVersion === 'string' &&
    /^[\w.+-]{1,64}$/.test(clientVersion)
  ) {
    parts.push(`clientVersion=${clientVersion}`);
  }
  return parts.join(' ');
}

/**
 * Log-safe error fields; see `safeErrorMeta`. A type alias rather than an
 * interface so it is assignable to log metadata as is.
 */
export type SafeErrorMeta = {
  /** The error's name, or `NonError` when a non-object was thrown. */
  errorName: string;
  /** The error's own `code` when it is a number or reads as an error code. */
  errorCode?: string | number;
  /** The Prisma error code (`P2002`) of a Prisma error. */
  prismaCode?: string;
  /** V8 frame lines only, never the `Name: message` header. */
  stack?: string;
};

/**
 * Message-free metadata for a caught value: name, error code, Prisma code and
 * stack frames. It never includes the message, which can carry user content,
 * emails, tokens or query arguments. Absent fields are omitted, so the result
 * spreads into log metadata: `log.error('save failed', safeErrorMeta(error))`.
 *
 * `stack` stays a top-level field on purpose: LoggingWinston appends a
 * top-level `stack` to the log message, which lets Cloud Error Reporting group
 * the failure. The appended text is frames only (the message header is
 * stripped), so it carries no user content. Match event names by prefix or
 * substring, or on the jsonPayload field, for entries that carry a stack.
 */
export function safeErrorMeta(error: unknown): SafeErrorMeta {
  if (typeof error !== 'object' || error === null) {
    return { errorName: 'NonError' };
  }
  const name: unknown = Reflect.get(error, 'name');
  const meta: SafeErrorMeta = {
    errorName:
      typeof name === 'string' && IDENTIFIER_PATTERN.test(name)
        ? name
        : 'Error',
  };
  const code: unknown = Reflect.get(error, 'code');
  if (
    (typeof code === 'string' || typeof code === 'number') &&
    isErrorCodeValue(code)
  ) {
    meta.errorCode = code;
  }
  const prismaCode = isPrismaError(error) ? prismaCodeOf(error) : undefined;
  if (prismaCode !== undefined) meta.prismaCode = prismaCode;
  const stack = stackFramesOnly(error);
  if (stack !== undefined) meta.stack = stack;
  return meta;
}

/**
 * Preserve schema-level error metadata without turning arbitrary `Error.meta`
 * values into a backend logging side channel. Prisma metadata can contain
 * nested driver messages and rejected row values as well as safe model,
 * column, constraint, and type names, so only the latter may retain scalars.
 */
function sanitizeErrorMeta(
  value: unknown,
  depth = 0,
  preserveScalar = false,
): unknown {
  if (depth > MAX_DEPTH) return '[MaxDepth]';
  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeErrorMeta(item, depth + 1, preserveScalar),
    );
  }
  if (typeof value === 'object' && value !== null) {
    const sanitized: LogMeta = {};
    for (const [key, entryValue] of Object.entries(value)) {
      sanitized[key] = isSensitiveKey(key, entryValue)
        ? REDACTED
        : sanitizeErrorMeta(
            entryValue,
            depth + 1,
            SAFE_ERROR_META_KEY_PATTERN.test(key),
          );
    }
    return sanitized;
  }
  return preserveScalar ? sanitizeValue(value, depth) : REDACTED;
}

/**
 * Prisma errors get a summary message, frame-only stack and redacted cause
 * (both messages and driver causes can print argument values). Other errors
 * keep their message and stack, emails masked.
 */
function sanitizeError(error: Error, redactCodes = false): LogMeta {
  const prisma = isPrismaError(error);
  const serialized: LogMeta = {
    name: error.name,
    message: prisma ? prismaErrorSummary(error) : maskEmails(error.message),
    stack: prisma
      ? stackFramesOnly(error)
      : error.stack && maskEmails(error.stack),
  };
  if ('code' in error) {
    const { code } = error;
    if (
      typeof code === 'string' ||
      typeof code === 'number' ||
      typeof code === 'boolean'
    ) {
      serialized.code = isSensitiveKey('code', code, redactCodes)
        ? REDACTED
        : code;
    }
  }
  if ('cause' in error && error.cause !== undefined) {
    // Driver causes can include rejected row values in arbitrary fields and
    // nested Error messages. They are not a safe diagnostic projection.
    serialized.cause = prisma
      ? REDACTED
      : sanitizeValue(error.cause, 1, redactCodes);
  }
  if ('meta' in error && error.meta !== undefined) {
    serialized.meta = sanitizeErrorMeta(error.meta, 1);
  }
  return serialized;
}

function sanitizeValue(
  value: unknown,
  depth = 0,
  redactCodes = false,
): unknown {
  if (depth > MAX_DEPTH) return '[MaxDepth]';
  if (typeof value === 'string') return maskEmails(value);
  if (isErrorLike(value)) return sanitizeError(value, redactCodes);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, redactCodes));
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) {
    return sanitizeValue(
      Object.fromEntries(value.entries()),
      depth + 1,
      redactCodes,
    );
  }
  if (value instanceof Set) {
    return sanitizeValue(Array.from(value), depth + 1, redactCodes);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object' && value !== null) {
    const sanitized: LogMeta = {};
    for (const [key, entryValue] of Object.entries(value)) {
      sanitized[key] = isSensitiveKey(key, entryValue, redactCodes)
        ? REDACTED
        : sanitizeValue(
            entryValue,
            depth + 1,
            redactCodes || CODE_CONTEXT_PATTERN.test(key),
          );
    }
    return sanitized;
  }
  return value;
}

function sanitizeMeta(meta: LogMeta | undefined): LogMeta {
  if (!meta) return {};
  const sanitized: LogMeta = {};
  for (const [key, value] of Object.entries(meta)) {
    sanitized[key] = isSensitiveKey(key, value)
      ? REDACTED
      : sanitizeValue(value, 0, CODE_CONTEXT_PATTERN.test(key));
  }
  return sanitized;
}

function buildTransports(config: LoggerConfig): winston.transport[] {
  const transports: winston.transport[] = [
    new winston.transports.Console({ silent: !config.consoleEnabled }),
  ];
  if (config.gcpTransportEnabled) {
    transports.push(
      new LoggingWinston({
        ...(config.gcpProjectId ? { projectId: config.gcpProjectId } : {}),
        labels: {
          appType: config.appType,
          appVersion: config.appVersion,
          commitSha: config.commitSha,
          environment: config.environment,
          service: config.service,
        },
        redirectToStdout: config.redirectGcpToStdout,
        useMessageField: false,
      }),
    );
  }
  return transports;
}

class WinstonBackendLogger implements BackendLogger {
  constructor(
    private readonly logger: winston.Logger,
    private readonly baseMeta: LogMeta = {},
  ) {}

  child(meta: LogMeta): BackendLogger {
    return new WinstonBackendLogger(this.logger, {
      ...this.baseMeta,
      ...sanitizeMeta(meta),
    });
  }

  debug(message: string, meta?: LogMeta): void {
    this.write('debug', message, meta);
  }

  info(message: string, meta?: LogMeta): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: LogMeta): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: LogMeta): void {
    this.write('error', message, meta);
  }

  private write(level: LogLevel, message: string, meta?: LogMeta): void {
    this.logger.log(level, message, {
      ...this.baseMeta,
      ...sanitizeMeta(meta),
    });
  }
}

export function createBackendLogger(
  options: BackendLoggerOptions,
): BackendLogger {
  const config = readLoggerConfig(
    options.environment ?? process.env,
    options.defaults,
  );
  const logger = winston.createLogger({
    defaultMeta: {
      appType: config.appType,
      appVersion: config.appVersion,
      commitSha: config.commitSha,
      environment: config.environment,
      service: config.service,
    },
    exitOnError: false,
    format: winston.format.combine(
      winston.format.errors({ stack: true }),
      winston.format.timestamp(),
      winston.format.json(),
    ),
    level: config.level,
    transports: options.transports ?? buildTransports(config),
  });
  return new WinstonBackendLogger(logger);
}
