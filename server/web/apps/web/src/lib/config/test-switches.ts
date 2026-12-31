export const TEST_SWITCH_PREFIX = 'CANOPY_PORTAL_E2E';

export function findTestSwitches(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return Object.keys(env)
    .filter(
      (name) =>
        name.startsWith(TEST_SWITCH_PREFIX) && Boolean(env[name]?.trim()),
    )
    .sort();
}

export function testSwitchRefusalMessage(names: readonly string[]): string {
  return `Refusing to start: test-only switches are set in a production build: ${names.join(', ')}. Unset every ${TEST_SWITCH_PREFIX}* variable.`;
}

export const TEST_SWITCH_REFUSAL_REASON =
  'is a test-only switch and is refused in production';
