export const AGENT_SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;

export function isAgentSecretName(name: string): boolean {
  return AGENT_SECRET_NAME_PATTERN.test(name);
}

export const AGENT_SECRET_VALUE_MAX_LENGTH = 16_384;

export const AGENT_SECRET_REDACTION_MIN_LENGTH = 4;

export const AGENT_SECRET_SHORT_VALUE_WARNING_LENGTH = 8;
