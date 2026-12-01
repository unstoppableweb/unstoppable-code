// ---------------------------------------------------------------------------
// Production refusal for the web app's test-only switches (CAN-8179).
//
// Every `CANOPY_PORTAL_E2E*` variable is a harness switch (declared in
// `env-schema.harness.ts`). A production build strips every read of them, and
// a production server refuses to start while any is set, so a stray value
// fails loudly instead of sitting in the environment. The match is on the
// prefix on purpose: it also covers harness-only names the app never reads
// and names added later.
//
// Dependency-free, so the boot bundle (`validateEnv`) and the Next server
// start (`instrumentation-node.ts`) share it. Neither message spells out a
// full switch name, so the built-output seam scan never flags the refusal.
// ---------------------------------------------------------------------------

/** The prefix every test-only switch starts with. */
export const TEST_SWITCH_PREFIX = 'CANOPY_PORTAL_E2E';

/**
 * The sorted names of every test-only switch set in `env`. Set means non-empty
 * after trimming, as for every other setting, so `0` and `false` count.
 * Returns names only, never values.
 */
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

/** The `next start` refusal for `names`, as written to stderr. */
export function testSwitchRefusalMessage(names: readonly string[]): string {
  return `Refusing to start: test-only switches are set in a production build: ${names.join(', ')}. Unset every ${TEST_SWITCH_PREFIX}* variable.`;
}

/** The boot check's reason for one refused switch, after its name. */
export const TEST_SWITCH_REFUSAL_REASON =
  'is a test-only switch and is refused in production';
