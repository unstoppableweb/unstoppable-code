import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import {
  IPC_RESTORED_APP_ERROR,
  safeErrorProperty,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '@canopy/protocol/canopy-core';
import { readRemoteOperationFailure } from '@canopy/protocol/remote-control';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import {
  GitHubCloudApiError,
  GitHubCloudRepositoryApiError,
} from '../github/github-cloud-api';
import { MemoryRequestError } from '../memory/api';
import { TeamApiError } from '../organization/team-api';
import type { SettingsLogger } from '../host/settings-host';

export interface SettingsErrorFacts {
  readonly status?: number;
  readonly code?: string;
  readonly serverCode?: string;
  readonly offline: boolean;
  readonly uncertain: boolean;
}

export interface KnownSettingsError {
  readonly status?: number;
  readonly serverCode?: string;
  readonly code?: string;
  readonly copy: string;
}

export const SETTINGS_LOAD_ERROR_COPY = "Couldn't load this. Try again.";

export const SETTINGS_ROW_LOAD_ERROR_COPY =
  "Couldn't load this setting. Try again.";

export function settingsRowFailureCopy(copy: string): string {
  return copy === SETTINGS_LOAD_ERROR_COPY
    ? SETTINGS_ROW_LOAD_ERROR_COPY
    : copy;
}

export const SETTINGS_OFFLINE_ERROR_COPY =
  "You're offline. Check your connection and try again.";

export const SETTINGS_UNCERTAIN_ERROR_COPY =
  "Couldn't confirm that finished. Refresh to check before trying again.";

export const SETTINGS_ERROR_LOG_DETAIL_MAX = 200;

const UNCERTAIN_STATUSES: ReadonlySet<number> = new Set([502, 504]);

const ACCESS_LOST_CODES: ReadonlySet<string> = new Set([
  'unauthenticated',
  'expired',
  'forbidden',
]);

const FETCH_NETWORK_FAILURE =
  /failed to fetch|fetch failed|networkerror|network request failed|load failed/i;

interface RawFacts {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly serverCode: string | undefined;
}

function rawFacts(error: unknown): RawFacts {
  try {
    if (
      error instanceof SettingsOperationError ||
      error instanceof MemoryRequestError
    )
      return {
        status: error.status,
        code: error.code,
        serverCode: error.serverCode,
      };
    if (error instanceof TeamApiError)
      return { status: error.status, code: undefined, serverCode: error.code };
    if (
      error instanceof GitHubCloudApiError ||
      error instanceof GitHubCloudRepositoryApiError
    )
      return {
        status: error.status ?? undefined,
        code: error.kind,
        serverCode: error.code ?? undefined,
      };
  } catch {}
  return { status: undefined, code: undefined, serverCode: undefined };
}

function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function errorName(error: unknown): string | undefined {
  try {
    if (
      error instanceof Error ||
      (typeof DOMException !== 'undefined' && error instanceof DOMException)
    ) {
      const name = safeErrorProperty(error, 'name');
      return typeof name === 'string' ? name : undefined;
    }
  } catch {}
  return undefined;
}

function isFetchNetworkFailure(error: unknown): boolean {
  try {
    if (!(error instanceof TypeError)) return false;
    const message = safeErrorProperty(error, 'message');
    return typeof message === 'string' && FETCH_NETWORK_FAILURE.test(message);
  } catch {
    return false;
  }
}

function isUncertainOperationError(
  error: unknown,
  name: string | undefined,
): boolean {
  if (safeErrorProperty(error, 'outcome') === 'unknown') return true;
  if (
    name === 'RpcRemoteError' &&
    safeErrorProperty(error, 'code') === 'timeout'
  ) {
    return true;
  }
  const remoteFailure = readRemoteOperationFailure(error);
  if (
    remoteFailure !== undefined &&
    (remoteFailure.status === 'unavailable' ||
      remoteFailure.status === 'deadline_exceeded') &&
    (remoteFailure.retry.kind === 'never' ||
      remoteFailure.retry.kind === 'after_refresh')
  ) {
    return true;
  }
  if (
    safeErrorProperty(safeErrorProperty(error, 'operationFailure'), 'code') ===
    CANOPY_OUTCOME_UNKNOWN_CODE
  ) {
    return true;
  }
  const payload = safeErrorProperty(error, 'payload');
  const payloadKind = safeErrorProperty(payload, 'kind');
  const payloadRetryKind = safeErrorProperty(
    safeErrorProperty(payload, 'retry'),
    'kind',
  );
  if (
    safeErrorProperty(payload, 'code') === CANOPY_OUTCOME_UNKNOWN_CODE ||
    ((payloadKind === 'unavailable' || payloadKind === 'deadline_exceeded') &&
      (payloadRetryKind === 'never' || payloadRetryKind === 'after_refresh'))
  ) {
    return true;
  }
  const restored = safeErrorProperty(error, IPC_RESTORED_APP_ERROR);
  if (
    safeErrorProperty(
      safeErrorProperty(restored, 'detail'),
      'operationCode',
    ) === CANOPY_OUTCOME_UNKNOWN_CODE
  ) {
    return true;
  }
  return (
    safeErrorProperty(safeErrorProperty(error, 'detail'), 'operationCode') ===
    CANOPY_OUTCOME_UNKNOWN_CODE
  );
}

export function settingsErrorFacts(error: unknown): SettingsErrorFacts {
  const raw = rawFacts(error);
  const name = errorName(error);
  const uncertainOperation = isUncertainOperationError(error, name);
  const offline =
    raw.status === undefined &&
    (raw.code === 'offline' ||
      raw.code === 'network' ||
      isFetchNetworkFailure(error) ||
      (raw.code !== 'uncertain' && !uncertainOperation && browserOffline()));
  const uncertain =
    !offline &&
    ((raw.status !== undefined && UNCERTAIN_STATUSES.has(raw.status)) ||
      (raw.status === undefined && raw.code === 'uncertain') ||
      name === 'AbortError' ||
      name === 'TimeoutError' ||
      uncertainOperation);
  return {
    ...(raw.status !== undefined ? { status: raw.status } : {}),
    ...(raw.code !== undefined ? { code: raw.code } : {}),
    ...(raw.serverCode !== undefined ? { serverCode: raw.serverCode } : {}),
    offline,
    uncertain,
  };
}

export function isSettingsAccessLost(error: unknown): boolean {
  const facts = settingsErrorFacts(error);
  if (facts.status === 401 || facts.status === 403) return true;
  return facts.code !== undefined && ACCESS_LOST_CODES.has(facts.code);
}

function matchesKnown(
  facts: SettingsErrorFacts,
  known: KnownSettingsError,
): boolean {
  if (
    known.status === undefined &&
    known.serverCode === undefined &&
    known.code === undefined
  )
    return false;
  return (
    (known.status === undefined || known.status === facts.status) &&
    (known.serverCode === undefined || known.serverCode === facts.serverCode) &&
    (known.code === undefined || known.code === facts.code)
  );
}

function knownCopy(
  facts: SettingsErrorFacts,
  known: readonly KnownSettingsError[] | undefined,
): string | null {
  const match = known?.find((entry) => matchesKnown(facts, entry));
  return match?.copy ?? null;
}

export function findKnownSettingsError(
  error: unknown,
  known: readonly KnownSettingsError[] | undefined,
): KnownSettingsError | undefined {
  if (known === undefined || known.length === 0) return undefined;
  const facts = settingsErrorFacts(error);
  return known.find((entry) => matchesKnown(facts, entry));
}

export function settingsLoadErrorCopy(
  error: unknown,
  known?: readonly KnownSettingsError[],
): string {
  return (
    knownCopy(settingsErrorFacts(error), known) ?? SETTINGS_LOAD_ERROR_COPY
  );
}

export interface SettingsActionErrorOptions {
  readonly action: string;
  readonly known?: readonly KnownSettingsError[];
}

export function settingsActionErrorCopy(
  error: unknown,
  { action, known }: SettingsActionErrorOptions,
): string {
  const facts = settingsErrorFacts(error);
  const match = knownCopy(facts, known);
  if (match !== null) return match;
  if (facts.offline) return SETTINGS_OFFLINE_ERROR_COPY;
  if (facts.uncertain) return SETTINGS_UNCERTAIN_ERROR_COPY;
  return `Couldn't ${action}. Try again.`;
}

export function settingsErrorDetail(error: unknown): string | undefined {
  if (error instanceof TeamApiError || error instanceof MemoryRequestError)
    return error.serverDetail;
  if (error instanceof SettingsOperationError)
    return error.message !== error.code ? error.message : undefined;
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return undefined;
}

export interface SettingsFailure {
  readonly copy: string;
  readonly details?: string;
  readonly appError?: AppError;
}

export function settingsFailureDetails(
  error: unknown,
  copy: string,
): string | undefined {
  const detail = settingsErrorDetail(error)?.trim();
  if (detail === undefined || detail === '' || detail === copy.trim())
    return undefined;
  return detail;
}

function settingsAppError(error: unknown): AppError | undefined {
  try {
    return toAppError(error);
  } catch {
    return undefined;
  }
}

export function settingsFailure(error: unknown, copy: string): SettingsFailure {
  const details = settingsFailureDetails(error, copy);
  const appError = settingsAppError(error);
  return {
    copy,
    ...(details === undefined ? {} : { details }),
    ...(appError === undefined ? {} : { appError }),
  };
}

function truncateDetail(detail: string): string {
  return detail.length > SETTINGS_ERROR_LOG_DETAIL_MAX
    ? `${detail.slice(0, SETTINGS_ERROR_LOG_DETAIL_MAX)}…`
    : detail;
}

export function logSettingsError(
  logger: SettingsLogger,
  context: string,
  error: unknown,
): void {
  const facts = settingsErrorFacts(error);
  const detail = settingsErrorDetail(error);
  const parts = [
    facts.status !== undefined ? `status=${facts.status}` : null,
    facts.code !== undefined ? `code=${facts.code}` : null,
    facts.serverCode !== undefined ? `serverCode=${facts.serverCode}` : null,
    facts.offline ? 'offline' : null,
    facts.uncertain ? 'uncertain' : null,
  ].filter((part): part is string => part !== null);
  const summary = parts.length > 0 ? ` (${parts.join(' ')})` : '';
  const text =
    detail !== undefined && detail !== '' ? `: ${truncateDetail(detail)}` : '';
  logger.warn(`${context} failed${summary}${text}`, {
    ...facts,
    ...(detail !== undefined ? { detail } : {}),
    errorName: errorName(error),
  });
}
