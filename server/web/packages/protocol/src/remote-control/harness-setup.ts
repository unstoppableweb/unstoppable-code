function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return (
    typeof value === 'string' && allowed.some((option) => option === value)
  );
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function field<K extends string, V>(
  key: K,
  value: V | undefined,
): { [P in K]?: V } {
  const result: { [P in K]?: V } = {};
  if (value !== undefined) result[key] = value;
  return result;
}

interface ManagedRuntimeFields {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly version: string;
  readonly percent?: number;
  readonly archiveBytes?: number;
}

function readManagedRuntimeFields(
  value: Record<string, unknown>,
): ManagedRuntimeFields | null {
  if (
    typeof value.supported !== 'boolean' ||
    typeof value.installed !== 'boolean' ||
    typeof value.enabled !== 'boolean' ||
    typeof value.version !== 'string'
  )
    return null;
  return {
    supported: value.supported,
    installed: value.installed,
    enabled: value.enabled,
    version: value.version,
    ...field('percent', optionalNumber(value.percent)),
    ...field('archiveBytes', optionalNumber(value.archiveBytes)),
  };
}

export const HARNESS_CURSOR_PHASES = [
  'idle',
  'downloading',
  'verifying',
  'installing',
  'signing-out',
  'signing-in',
  'connected',
] as const;
export type HarnessCursorPhase = (typeof HARNESS_CURSOR_PHASES)[number];

export interface HarnessCursorAccount {
  readonly email: string;
}

export type HarnessCursorAccountIntent = 'change' | 'sign-in';

export const HARNESS_CURSOR_SIGN_IN_CLIENT = Object.freeze({
  signInLink: true,
} as const);

export interface HarnessCursorStatus extends ManagedRuntimeFields {
  readonly phase: HarnessCursorPhase;
  readonly account?: HarnessCursorAccount | null;
  readonly signInUrl?: string;
}

export function readHarnessCursorAccount(
  value: unknown,
): HarnessCursorAccount | null {
  return isRecord(value) && typeof value.email === 'string'
    ? { email: value.email }
    : null;
}

export function readHarnessCursorStatus(
  value: unknown,
): HarnessCursorStatus | null {
  if (!isRecord(value) || !oneOf(value.phase, HARNESS_CURSOR_PHASES))
    return null;
  const base = readManagedRuntimeFields(value);
  if (!base) return null;
  return {
    ...base,
    phase: value.phase,
    ...(value.account === null
      ? { account: null }
      : field('account', readHarnessCursorAccount(value.account) ?? undefined)),
    ...field('signInUrl', optionalString(value.signInUrl)),
  };
}

export const HARNESS_COPILOT_PHASES = [
  'idle',
  'downloading',
  'verifying',
  'installing',
  'authorizing',
  'checking',
  'connected',
] as const;
export type HarnessCopilotPhase = (typeof HARNESS_COPILOT_PHASES)[number];

export interface HarnessCopilotAccount {
  readonly host: string;
  readonly login: string;
}

export interface HarnessCopilotStatus extends ManagedRuntimeFields {
  readonly phase: HarnessCopilotPhase;
  readonly account?: HarnessCopilotAccount | null;
  readonly userCode?: string;
  readonly verificationUri?: string;
  readonly expiresAt?: string;
}

export function readHarnessCopilotAccount(
  value: unknown,
): HarnessCopilotAccount | null {
  return isRecord(value) &&
    typeof value.host === 'string' &&
    typeof value.login === 'string'
    ? { host: value.host, login: value.login }
    : null;
}

export function readHarnessCopilotStatus(
  value: unknown,
): HarnessCopilotStatus | null {
  if (!isRecord(value) || !oneOf(value.phase, HARNESS_COPILOT_PHASES))
    return null;
  const base = readManagedRuntimeFields(value);
  if (!base) return null;
  return {
    ...base,
    phase: value.phase,
    ...(value.account === null
      ? { account: null }
      : field(
          'account',
          readHarnessCopilotAccount(value.account) ?? undefined,
        )),
    ...field('userCode', optionalString(value.userCode)),
    ...field('verificationUri', optionalString(value.verificationUri)),
    ...field('expiresAt', optionalString(value.expiresAt)),
  };
}

export type HarnessCopilotRepair =
  | 'restart-background-service'
  | 'take-over-background-service';

export const COPILOT_SIGN_IN_IN_APP_REFUSAL =
  'Your Copilot sign-in is kept by the desktop app, so nothing was sent. Open or update the desktop app, or connect Copilot in Settings, then send your message again.';

export type HarnessCopilotRepairFailure =
  | 'service_managed'
  | 'another_app_owns'
  | 'claim_unavailable'
  | 'setup_running'
  | 'not_allowed_now'
  | 'did_not_stop'
  | 'lost_race'
  | 'did_not_start';
export type HarnessCopilotRepairOutcome = 'done' | HarnessCopilotRepairFailure;

export type HarnessCopilotRepairCheck =
  | { readonly kind: 'clear' }
  | { readonly kind: 'confirm' }
  | {
      readonly kind: 'refused';
      readonly outcome: HarnessCopilotRepairFailure;
    };

export const HARNESS_OPENCODE_PHASES = [
  'idle',
  'downloading',
  'verifying',
  'installing',
  'discovering',
  'connected',
] as const;
export type HarnessOpenCodePhase = (typeof HARNESS_OPENCODE_PHASES)[number];

export interface HarnessOpenCodeStatus extends ManagedRuntimeFields {
  readonly phase: HarnessOpenCodePhase;
}

export function readHarnessOpenCodeStatus(
  value: unknown,
): HarnessOpenCodeStatus | null {
  if (!isRecord(value) || !oneOf(value.phase, HARNESS_OPENCODE_PHASES))
    return null;
  const base = readManagedRuntimeFields(value);
  return base ? { ...base, phase: value.phase } : null;
}

export const HARNESS_ANTIGRAVITY_RUNTIME_PHASES = [
  'idle',
  'downloading',
  'verifying',
  'installed',
  'failed',
] as const;
export type HarnessAntigravityRuntimePhase =
  (typeof HARNESS_ANTIGRAVITY_RUNTIME_PHASES)[number];

export interface HarnessAntigravityRuntimeStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly managed: boolean;
  readonly version: string;
  readonly phase: HarnessAntigravityRuntimePhase;
  readonly executable?: string;
  readonly error?: string;
  readonly detached?: true;
}

export function readHarnessAntigravityRuntimeStatus(
  value: unknown,
): HarnessAntigravityRuntimeStatus | null {
  if (
    !isRecord(value) ||
    typeof value.supported !== 'boolean' ||
    typeof value.installed !== 'boolean' ||
    typeof value.managed !== 'boolean' ||
    typeof value.version !== 'string' ||
    !oneOf(value.phase, HARNESS_ANTIGRAVITY_RUNTIME_PHASES)
  )
    return null;
  return {
    supported: value.supported,
    installed: value.installed,
    managed: value.managed,
    version: value.version,
    phase: value.phase,
    ...field('executable', optionalString(value.executable)),
    ...field('error', optionalString(value.error)),
    ...(value.detached === true ? { detached: true } : {}),
  };
}

export interface HarnessProviderAuthStatus {
  readonly authenticated: boolean;
  readonly accountLabel: string | null;
  readonly detail: string | null;
  readonly error: string | null;
  readonly planType?: string | null;
  readonly workspaceName?: string | null;
  readonly probeFailed?: boolean;
}

export function readHarnessProviderAuthStatus(
  value: unknown,
): HarnessProviderAuthStatus | null {
  if (!isRecord(value) || typeof value.authenticated !== 'boolean') return null;
  return {
    authenticated: value.authenticated,
    accountLabel: nullableString(value.accountLabel),
    detail: nullableString(value.detail),
    error: nullableString(value.error),
    ...(value.planType === undefined
      ? {}
      : { planType: nullableString(value.planType) }),
    ...(value.workspaceName === undefined
      ? {}
      : { workspaceName: nullableString(value.workspaceName) }),
    ...(value.probeFailed === true ? { probeFailed: true } : {}),
  };
}

export const HARNESS_CODEX_LOGIN_PHASES = [
  'ready',
  'confirm',
  'pausing',
  'waiting',
  'verifying',
  'complete',
  'verification-failed',
] as const;
export type HarnessCodexLoginPhase =
  (typeof HARNESS_CODEX_LOGIN_PHASES)[number];

export interface HarnessCodexLoginState {
  readonly attemptId: string | null;
  readonly phase: HarnessCodexLoginPhase;
  readonly activeWorkCount: number;
  readonly method?: 'chatgpt' | 'chatgptDeviceCode';
  readonly userCode?: string;
  readonly verificationUrl?: string;
  readonly outcome?: 'success' | 'cancelled' | 'failed';
  readonly account?: HarnessProviderAuthStatus;
  readonly error?: string;
  readonly refusal?: 'already-running';
}

export function readHarnessCodexLoginState(
  value: unknown,
): HarnessCodexLoginState | null {
  if (
    !isRecord(value) ||
    !oneOf(value.phase, HARNESS_CODEX_LOGIN_PHASES) ||
    (value.attemptId !== null && typeof value.attemptId !== 'string') ||
    typeof value.activeWorkCount !== 'number'
  )
    return null;
  const method = oneOf(value.method, ['chatgpt', 'chatgptDeviceCode'] as const)
    ? value.method
    : undefined;
  const outcome = oneOf(value.outcome, [
    'success',
    'cancelled',
    'failed',
  ] as const)
    ? value.outcome
    : undefined;
  return {
    attemptId: value.attemptId,
    phase: value.phase,
    activeWorkCount: value.activeWorkCount,
    ...field('method', method),
    ...field('userCode', optionalString(value.userCode)),
    ...(method === 'chatgptDeviceCode'
      ? field('verificationUrl', optionalString(value.verificationUrl))
      : {}),
    ...field('outcome', outcome),
    ...field(
      'account',
      readHarnessProviderAuthStatus(value.account) ?? undefined,
    ),
    ...field('error', optionalString(value.error)),
    ...(value.refusal === 'already-running'
      ? { refusal: 'already-running' }
      : {}),
  };
}

export const BROWSER_SIGN_IN_PROVIDERS = [
  'claude',
  'opencode',
  'antigravity',
] as const;
export type HarnessSignInProvider = (typeof BROWSER_SIGN_IN_PROVIDERS)[number];

export const BROWSER_SIGN_IN_COLUMNS = 100;
export const BROWSER_SIGN_IN_ROWS = 30;
export const BROWSER_SIGN_IN_MAX_COLUMNS = 500;
export const BROWSER_SIGN_IN_MAX_ROWS = 200;

export const BROWSER_SIGN_IN_LINE_MAX_LENGTH = 2048;
export const BROWSER_SIGN_IN_SESSION_ID_MAX_LENGTH = 128;

export interface HarnessSignInSession {
  readonly sessionId: string;
}

export interface HarnessSignInOutput {
  readonly sessionId: string;
  readonly data: string;
}

export interface HarnessSignInExit {
  readonly sessionId: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export function readHarnessSignInSession(
  value: unknown,
): HarnessSignInSession | null {
  return isRecord(value) && typeof value.sessionId === 'string'
    ? { sessionId: value.sessionId }
    : null;
}

export function readHarnessSignInOutput(
  value: unknown,
): HarnessSignInOutput | null {
  return isRecord(value) &&
    typeof value.sessionId === 'string' &&
    typeof value.data === 'string'
    ? { sessionId: value.sessionId, data: value.data }
    : null;
}

export function readHarnessSignInExit(
  value: unknown,
): HarnessSignInExit | null {
  if (!isRecord(value) || typeof value.sessionId !== 'string') return null;
  const exitCode =
    typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)
      ? value.exitCode
      : null;
  return {
    sessionId: value.sessionId,
    exitCode,
    signal: nullableString(value.signal),
  };
}

export function isHarnessSignInCodeLine(line: string): boolean {
  return (
    line.length > 0 &&
    line.length <= BROWSER_SIGN_IN_LINE_MAX_LENGTH &&
    // eslint-disable-next-line no-control-regex -- the check is for them.
    !/[\u0000-\u001f\u007f-\u009f]/u.test(line)
  );
}
