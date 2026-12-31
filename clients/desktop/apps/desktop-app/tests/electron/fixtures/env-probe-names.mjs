// The canary names of the launch-isolation check in app-launch.spec.mjs.
// One list for the spec (which sets each name in the test process) and the
// env probe (which inspects each one), so no probe can inspect fewer names.
export const ENV_PROBE_CANARY_NAMES = Object.freeze([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  // An allowed harness prefix with a credential-shaped name.
  'CANOPY_E2E_ENV_PROBE_TOKEN',
  'CANOPY_E2E_ENV_PROBE_DATABASE_URL',
  'CANOPY_E2E_ENV_PROBE_DSN',
  'CANOPY_E2E_ENV_PROBE_CONNECTION_STRING',
  'CANOPY_E2E_ENV_PROBE_CERT',
  // On no allowlist at all.
  'E2E_ENV_PROBE_UNLISTED',
]);
