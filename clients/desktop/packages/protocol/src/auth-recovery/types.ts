export type AuthDependencyClass = 'provider' | 'mcp' | 'integration';

export type AuthFailureClass =
  | 'unauthenticated'
  | 'expired'
  | 'revoked'
  | 'reauthorization_required'
  | 'quota_exceeded'
  | 'insufficient_scope'
  | 'misconfigured'
  | 'provider_outage'
  | 'network_error'
  | 'unsupported_auth_method';

export type AuthSettingsTarget =
  | { page: 'mcp-servers'; serverId?: string }
  | { page: 'integrations'; integration: 'github' | 'linear' }
  | { page: 'provider-accounts'; provider: 'claude' | 'codex' };

export type AuthRecoveryMethod =
  | { kind: 'provider_terminal'; provider: 'claude' | 'codex' }
  | { kind: 'mcp_oauth'; serverId: string; configId: string }
  | { kind: 'claude_mcp'; serverName: string }
  | { kind: 'github_login' }
  | { kind: 'linear_login' }
  | { kind: 'settings_deeplink'; target: AuthSettingsTarget }
  | { kind: 'none' };

export interface AuthDependencyFailure {
  dependencyClass: AuthDependencyClass;
  dependencyId: string;
  displayName: string;
  failureClass: AuthFailureClass;
  recovery: AuthRecoveryMethod;
  detail?: string;
}

export const RECOVERABLE_AUTH_FAILURE_CLASSES: readonly AuthFailureClass[] = [
  'unauthenticated',
  'expired',
  'revoked',
  'reauthorization_required',
];

export function isRecoverableAuthFailureClass(
  value: AuthFailureClass,
): boolean {
  return RECOVERABLE_AUTH_FAILURE_CLASSES.includes(value);
}

export function isValidAuthDependencyFailure(
  value: AuthDependencyFailure,
): boolean {
  if (value.recovery.kind === 'none') {
    return true;
  }
  return isRecoverableAuthFailureClass(value.failureClass);
}

export const CANOPY_AUTH_FAILURE_EVENT_TYPE = 'canopy_auth_failure';

export interface CanopyAuthFailureEventData {
  type: typeof CANOPY_AUTH_FAILURE_EVENT_TYPE;
  toolUseId?: string;
  failure: AuthDependencyFailure;
  failures?: AuthDependencyFailure[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isAuthDependencyClass(value: unknown): value is AuthDependencyClass {
  return value === 'provider' || value === 'mcp' || value === 'integration';
}

function isAuthFailureClass(value: unknown): value is AuthFailureClass {
  return (
    value === 'unauthenticated' ||
    value === 'expired' ||
    value === 'revoked' ||
    value === 'reauthorization_required' ||
    value === 'quota_exceeded' ||
    value === 'insufficient_scope' ||
    value === 'misconfigured' ||
    value === 'provider_outage' ||
    value === 'network_error' ||
    value === 'unsupported_auth_method'
  );
}

function isAuthSettingsTarget(value: unknown): value is AuthSettingsTarget {
  if (!isRecord(value)) return false;
  switch (value.page) {
    case 'mcp-servers':
      return value.serverId === undefined || typeof value.serverId === 'string';
    case 'integrations':
      return value.integration === 'github' || value.integration === 'linear';
    case 'provider-accounts':
      return value.provider === 'claude' || value.provider === 'codex';
    default:
      return false;
  }
}

function isAuthRecoveryMethod(value: unknown): value is AuthRecoveryMethod {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case 'provider_terminal':
      return value.provider === 'claude' || value.provider === 'codex';
    case 'mcp_oauth':
      return (
        typeof value.serverId === 'string' && typeof value.configId === 'string'
      );
    case 'claude_mcp':
      return typeof value.serverName === 'string' && value.serverName !== '';
    case 'github_login':
    case 'linear_login':
    case 'none':
      return true;
    case 'settings_deeplink':
      return isAuthSettingsTarget(value.target);
    default:
      return false;
  }
}

export function isAuthDependencyFailureShape(
  value: unknown,
): value is AuthDependencyFailure {
  return (
    isRecord(value) &&
    isAuthDependencyClass(value.dependencyClass) &&
    typeof value.dependencyId === 'string' &&
    typeof value.displayName === 'string' &&
    isAuthFailureClass(value.failureClass) &&
    isAuthRecoveryMethod(value.recovery) &&
    (value.detail === undefined || typeof value.detail === 'string')
  );
}

export function isAuthDependencyFailure(
  value: unknown,
): value is AuthDependencyFailure {
  if (
    !isRecord(value) ||
    !isAuthDependencyClass(value.dependencyClass) ||
    typeof value.dependencyId !== 'string' ||
    typeof value.displayName !== 'string' ||
    !isAuthFailureClass(value.failureClass) ||
    !isAuthRecoveryMethod(value.recovery) ||
    (value.detail !== undefined && typeof value.detail !== 'string')
  ) {
    return false;
  }

  const candidate: AuthDependencyFailure = {
    dependencyClass: value.dependencyClass,
    dependencyId: value.dependencyId,
    displayName: value.displayName,
    failureClass: value.failureClass,
    recovery: value.recovery,
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
  };
  return isValidAuthDependencyFailure(candidate);
}

export function isCanopyAuthFailureEventData(
  value: unknown,
): value is CanopyAuthFailureEventData {
  return (
    isRecord(value) &&
    value.type === CANOPY_AUTH_FAILURE_EVENT_TYPE &&
    (value.toolUseId === undefined || typeof value.toolUseId === 'string') &&
    isAuthDependencyFailure(value.failure) &&
    (value.failures === undefined ||
      (isUnknownArray(value.failures) &&
        value.failures.every(isAuthDependencyFailure)))
  );
}

export interface AuthFailureCarrier {
  authFailure?: unknown;
  authFailures?: unknown;
}

export interface AuthDependencyFailureRead {
  failures: AuthDependencyFailure[];
  hasVerdict: boolean;
}

export function readAuthDependencyFailures(
  carrier: AuthFailureCarrier,
): AuthDependencyFailureRead {
  const raw: unknown[] = [];
  if (isUnknownArray(carrier.authFailures)) {
    raw.push(...carrier.authFailures);
  }
  if (carrier.authFailure !== undefined && carrier.authFailure !== null) {
    raw.push(carrier.authFailure);
  }

  const failures: AuthDependencyFailure[] = [];
  const seen = new Set<string>();
  let hasVerdict = false;
  for (const entry of raw) {
    if (!isAuthDependencyFailureShape(entry)) continue;
    hasVerdict = true;
    if (!isValidAuthDependencyFailure(entry)) continue;
    if (seen.has(entry.dependencyId)) continue;
    seen.add(entry.dependencyId);
    failures.push(entry);
  }
  return { failures, hasVerdict };
}
