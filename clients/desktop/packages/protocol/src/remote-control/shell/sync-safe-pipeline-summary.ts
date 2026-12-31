import type {
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineSummary,
} from './index';

const SENSITIVE_TOKENS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'credential',
  'credentials',
  'apikey',
  'auth',
  'bearer',
  'cookie',
  'session',
  'jwt',
  'certificate',
  'cert',
  'privatekey',
  'pin',
  'passcode',
  'passphrase',
  'otp',
  'totp',
  'mfa',
]);
const SENSITIVE_COMPOUNDS = new Set([
  'api key',
  'private key',
  'access key',
  'secret key',
  'client secret',
  'ssh key',
  'signing key',
  'encryption key',
  'access code',
  'security code',
  'auth code',
  'verification code',
]);

function tokenizeInputName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

const CREDENTIAL_LIKE_VALUE: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s@]+@/i,
  /\b(?:token|secret|password|passwd|api[_-]?key)\s*[=:]\s*\S{8,}/i,
  /\b[A-Za-z0-9+/_-]{40,}={0,2}\b/,
];

export function isSensitivePipelineInputName(name: string): boolean {
  const tokens = tokenizeInputName(name);
  if (tokens.some((token) => SENSITIVE_TOKENS.has(token))) return true;
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    if (SENSITIVE_COMPOUNDS.has(`${tokens[index]} ${tokens[index + 1]}`)) {
      return true;
    }
  }
  return false;
}

export function looksLikeCredential(value: string): boolean {
  return CREDENTIAL_LIKE_VALUE.some((pattern) => pattern.test(value));
}

const MAX_SYNCED_DESCRIPTION_LENGTH = 512;

function syncableDescription(description: unknown): string | undefined {
  return typeof description === 'string' &&
    description.length <= MAX_SYNCED_DESCRIPTION_LENGTH &&
    !looksLikeCredential(description)
    ? description
    : undefined;
}

function sanitizeInput(
  name: string,
  input: RemoteControlPipelineInputDefinition,
): RemoteControlPipelineInputDefinition {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- stripped on purpose
  const { default: _default, options: _options, description, ...rest } = input;
  const keptDescription = isSensitivePipelineInputName(name)
    ? undefined
    : syncableDescription(description);
  return {
    ...rest,
    ...(keptDescription !== undefined ? { description: keptDescription } : {}),
  };
}

export function sanitizePipelineSummaryForSync(
  summary: RemoteControlPipelineSummary,
): RemoteControlPipelineSummary {
  const {
    description,
    taskReadyInputs,
    planReadyInputs,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- stripped on purpose
    revision: _revision,
    ...rest
  } = summary;
  const sanitizeInputs = (
    inputs: Record<string, RemoteControlPipelineInputDefinition> | undefined,
  ): Record<string, RemoteControlPipelineInputDefinition> | undefined =>
    inputs
      ? Object.fromEntries(
          Object.entries(inputs).map(([name, input]) => [
            name,
            sanitizeInput(name, input),
          ]),
        )
      : undefined;
  const sanitizedTaskReadyInputs = sanitizeInputs(taskReadyInputs);
  const sanitizedPlanReadyInputs = sanitizeInputs(planReadyInputs);
  return {
    ...rest,
    description: syncableDescription(description) ?? '',
    ...(sanitizedTaskReadyInputs !== undefined
      ? { taskReadyInputs: sanitizedTaskReadyInputs }
      : {}),
    ...(sanitizedPlanReadyInputs !== undefined
      ? { planReadyInputs: sanitizedPlanReadyInputs }
      : {}),
  };
}
