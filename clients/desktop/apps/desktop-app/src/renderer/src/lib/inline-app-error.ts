import {
  AppErrorSchema,
  attachOperationRetryAdvice,
  createAppError,
  operationAllowsTryAgain,
  operationRetryAdviceFor,
  type AppError,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from './errors';

export interface InlineFailure {
  error: string | AppError;
  details?: string;
}

const PROGRAMMING_ERROR_NAMES = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AppErrorValidation',
]);

const MESSAGE_CLASSIFIERS: ReadonlyArray<readonly [RegExp, AppErrorCode]> = [
  [/\bENOSPC\b|No space left on device/i, 'external.disk_full'],
  [
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)\b|Could not resolve host|Failed to connect to/i,
    'external.offline',
  ],
  [
    /Authentication failed for|Bad credentials|\bHTTP 401\b|401 Unauthorized|could not read Username for/i,
    'external.sign_in_required',
  ],
];

const STATUS_CODES: Readonly<Record<string, AppErrorCode>> = {
  ENOSPC: 'external.disk_full',
  ENOTFOUND: 'external.offline',
  EAI_AGAIN: 'external.offline',
  ECONNREFUSED: 'external.offline',
  ENETUNREACH: 'external.offline',
  '401': 'external.sign_in_required',
};

function recognizedExternalCode(error: AppError): AppErrorCode | undefined {
  const status = error.detail.status;
  if (status !== undefined) {
    const byStatus = STATUS_CODES[String(status)];
    if (byStatus) return byStatus;
  }
  const message = error.detail.message;
  for (const [pattern, code] of MESSAGE_CLASSIFIERS) {
    if (pattern.test(message)) return code;
  }
  return undefined;
}

function reclassify(error: AppError, code: AppErrorCode): AppError {
  const parsed = AppErrorSchema.safeParse({
    ...createAppError(code),
    referenceId: error.referenceId,
    occurredAt: error.occurredAt,
    detail: error.detail,
    ...(error.source === undefined ? {} : { source: error.source }),
  });
  if (!parsed.success) return error;
  attachOperationRetryAdvice(parsed.data, operationRetryAdviceFor(error));
  return parsed.data;
}

export function inlineFailure(
  appError: AppError,
  copy?: string,
): InlineFailure {
  if (appError.kind !== 'defect' || appError.recordedBy !== undefined)
    return { error: appError };
  const name = appError.detail.name;
  if (name === undefined || PROGRAMMING_ERROR_NAMES.has(name))
    return { error: appError };
  const code = recognizedExternalCode(appError);
  if (code) return { error: reclassify(appError, code) };
  if (!copy || name !== 'Error' || refusesTryAgain(appError))
    return { error: appError };
  const message = appError.detail.message.trim();
  return message ? { error: copy, details: message } : { error: copy };
}

export function refusesTryAgain(error: AppError): boolean {
  const advice = operationRetryAdviceFor(error);
  return advice !== undefined && !operationAllowsTryAgain(advice);
}

const RAW_FAILURE_TEXT = /[\\/]|\bE[A-Z]{3,}\b/;
const IPC_WRAPPER = /^Error invoking remote method '[^']+': (?:Error: )?/;

export function inlineFailureWithMainSentence(
  appError: AppError,
  copy: string,
): InlineFailure {
  const failure = inlineFailure(appError, copy);
  if (typeof failure.error !== 'string' || failure.details === undefined)
    return failure;
  const message = failure.details.replace(IPC_WRAPPER, '').trim();
  return message === '' || RAW_FAILURE_TEXT.test(message)
    ? failure
    : { error: message };
}

const DELETE_REFUSAL =
  /^Couldn't (?:change this because it belongs to|delete the \w+ because) /;

export function refusalText(error: AppError | undefined): string | undefined {
  return error?.code === 'input.not_accepted' &&
    DELETE_REFUSAL.test(error.copy.title)
    ? [error.copy.title, error.copy.description].filter(Boolean).join(' ')
    : undefined;
}

export function inputFailure(title: string): InlineFailure {
  return {
    error: createAppError('input.not_accepted', { copy: { title } }),
  };
}

export function inlineFailureText(
  failure: InlineFailure | null,
): string | null {
  if (!failure) return null;
  return typeof failure.error === 'string'
    ? failure.error
    : failure.error.copy.title;
}

export function inlineFailureReason(
  failure: InlineFailure | null,
): string | undefined {
  if (!failure) return undefined;
  const raw =
    typeof failure.error === 'string'
      ? failure.details
      : (failure.details ?? failure.error.detail.message);
  const reason = raw?.trim();
  return reason ? extractIpcErrorMessage(reason) : undefined;
}
