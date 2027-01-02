import { BRAND } from '@canopy/brand/current';
import { stripActionEnvironment } from '@canopy/core-runtime/user-environment';

export function withoutAgentSecretValues(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return stripAgentSecretValues({ ...env });
}

export function stripAgentSecretValues(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  stripActionEnvironment(env, BRAND.environment.prefixes);
  return env;
}
