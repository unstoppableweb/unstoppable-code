import type { CoreProviderAuthStatus } from '@canopy/protocol/canopy-core';

// ---------------------------------------------------------------------------
// Pure Claude native auth status helpers shared by core-daemon and core-runtime
// (CAN-9909). Zero Electron or desktop-shared dependencies; never returns or
// retains raw OAuth tokens.
// ---------------------------------------------------------------------------

export interface ClaudeOauthPlanMetadata {
  readonly rateLimitTier?: string;
}

const USER_SUPPLIED_CLAUDE_CREDENTIAL_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
];

const USER_SUPPLIED_CLAUDE_REDIRECT_FLAGS: readonly string[] = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
];

const DISABLED_FLAG_VALUES: ReadonlySet<string> = new Set([
  '0',
  'false',
  'off',
  'no',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTrimmedString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  return typeof field === 'string' && field.trim().length > 0
    ? field.trim()
    : null;
}

function readRawString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === 'string' ? field : undefined;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | null {
  const field = value[key];
  return typeof field === 'boolean' ? field : null;
}

function buildClaudeAuthDetail(
  payload: Record<string, unknown>,
): string | null {
  const method = readTrimmedString(payload, 'authMethod');
  const subscription = readTrimmedString(payload, 'subscriptionType');
  if (method && subscription) {
    return `${method} (${subscription})`;
  }
  return method ?? subscription;
}

/** Map a parsed `claude auth status --json` payload to the wire auth status. */
export function buildClaudeAuthStatusFromPayload(
  payload: Record<string, unknown>,
): CoreProviderAuthStatus {
  const authenticated = readBoolean(payload, 'loggedIn');
  if (authenticated === null) {
    throw new Error('Invalid Claude auth status response.');
  }
  const email = readTrimmedString(payload, 'email');
  const subscriptionType = readTrimmedString(payload, 'subscriptionType');
  const authMethod = readTrimmedString(payload, 'authMethod');
  let accountKind: CoreProviderAuthStatus['accountKind'] = 'unknown';
  if (authenticated) {
    if (subscriptionType) {
      accountKind = 'subscription';
    } else if (authMethod && /api[_\s-]*key/i.test(authMethod)) {
      accountKind = 'api_key';
    }
  }
  return {
    authenticated,
    accountLabel: email ?? readTrimmedString(payload, 'orgName'),
    detail: buildClaudeAuthDetail(payload),
    error: authenticated ? null : 'Claude is not authenticated.',
    accountEmail: authenticated ? email : null,
    planType: authenticated ? subscriptionType : null,
    accountKind,
  };
}

/**
 * Unwrap stdout from a non-zero `claude auth status --json` exit ONLY when it
 * carries an explicit `loggedIn: false` payload (Claude CLI's normal signed-out
 * exit). Every other non-zero exit remains an inconclusive probe failure.
 */
export function readConfirmedClaudeLogoutStdout(error: unknown): string | null {
  if (
    !isRecord(error) ||
    error.code !== 1 ||
    typeof error.stdout !== 'string'
  ) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(error.stdout);
    return isRecord(payload) && readBoolean(payload, 'loggedIn') === false
      ? error.stdout
      : null;
  } catch {
    return null;
  }
}

export function isMissingClaudeExecutableError(error: unknown): boolean {
  const errorCode =
    isRecord(error) && typeof error.code === 'string' ? error.code : null;
  return (
    errorCode === 'ENOENT' ||
    (error instanceof Error && error.message.includes('ENOENT'))
  );
}

/**
 * Resolve sub-plan tiers (`max` -> `rateLimitTier`, `team` + `default_claude_max_5x`
 * -> `team-premium`) without leaking any credential material.
 */
export function resolveClaudePlanType(
  subscriptionType: string | null,
  rateLimitTier: string | null,
): string | null {
  const plan = subscriptionType?.trim().toLowerCase() ?? '';
  switch (plan) {
    case 'pro':
      return 'pro';
    case 'enterprise':
      return 'enterprise';
    case 'team':
      return rateLimitTier === 'default_claude_max_5x'
        ? 'team-premium'
        : 'team';
    case 'max':
      return rateLimitTier || 'max';
    default:
      return plan.startsWith('max') ? rateLimitTier || subscriptionType : null;
  }
}

/**
 * Extract only the non-secret rate limit tier
 * from Claude Code's OAuth credentials JSON, regardless of token expiry.
 */
export function parseClaudeOauthPlanMetadataJson(
  raw: string,
): ClaudeOauthPlanMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw.trim());
    if (!isRecord(parsed)) return null;
    const oauthValue = parsed['claudeAiOauth'];
    if (!isRecord(oauthValue)) return null;
    const accessToken = readRawString(oauthValue, 'accessToken')?.trim();
    const expiresAt = oauthValue['expiresAt'];
    if (
      !accessToken ||
      (expiresAt !== undefined &&
        expiresAt !== null &&
        (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)))
    ) {
      return null;
    }
    const tier = readRawString(oauthValue, 'rateLimitTier');
    return {
      rateLimitTier:
        tier && /^default_claude_max_\d{1,3}x$/.test(tier) ? tier : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Whether an effective agent spawn environment supplies a Claude credential or
 * enabled Bedrock/Vertex redirect not visible to the clean auth probe.
 * Deliberately excludes `ANTHROPIC_BASE_URL` (a route, not a credential).
 */
export function hasUserSuppliedClaudeCredentialInEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const hasKey = USER_SUPPLIED_CLAUDE_CREDENTIAL_KEYS.some(
    (key) => (env[key] ?? '').trim().length > 0,
  );
  if (hasKey) return true;
  return USER_SUPPLIED_CLAUDE_REDIRECT_FLAGS.some((key) => {
    const value = (env[key] ?? '').trim().toLowerCase();
    return value.length > 0 && !DISABLED_FLAG_VALUES.has(value);
  });
}
