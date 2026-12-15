/**
 * Process-level Codex feature overrides for every Canopy app-server.
 *
 * These `-c` pairs are applied before caller `configArgs`, so a later `-c`
 * for the same key still wins. Native pipeline admission classifies the
 * resulting session-flag layer against this list and declines anything else.
 *
 * Codex 0.177 made `omit_skill_descriptions` stable and default-on
 * (openai/codex#65812). That lists plugin skills by name and locator only,
 * and sessions stop picking them up from the SKILL.md description
 * (openai/codex#67374). Canopy keeps the description.
 */
export const CODEX_APP_SERVER_FEATURE_CONFIG_ARGS: readonly string[] = [
  '-c',
  'features.plugin_discovery_prefetch=false',
  '-c',
  'features.omit_skill_descriptions=false',
];

const FEATURE_ASSIGNMENT = /^features\.([^=]+)=(true|false)$/;

/** The feature map Codex reports for {@link CODEX_APP_SERVER_FEATURE_CONFIG_ARGS}. */
export function codexAppServerSessionFeatureOverrides(): Readonly<
  Record<string, boolean>
> {
  if (CODEX_APP_SERVER_FEATURE_CONFIG_ARGS.length % 2 !== 0) {
    throw new Error('Codex app-server feature config args must be -c pairs');
  }
  const features: Record<string, boolean> = {};
  for (
    let index = 0;
    index < CODEX_APP_SERVER_FEATURE_CONFIG_ARGS.length;
    index += 2
  ) {
    const flag = CODEX_APP_SERVER_FEATURE_CONFIG_ARGS[index];
    const assignment = CODEX_APP_SERVER_FEATURE_CONFIG_ARGS[index + 1];
    const match =
      flag === '-c' && assignment !== undefined
        ? FEATURE_ASSIGNMENT.exec(assignment)
        : null;
    const name = match?.[1];
    const value = match?.[2];
    if (name === undefined || (value !== 'true' && value !== 'false')) {
      throw new Error(
        'Codex app-server feature config args must set features.<name>=true|false',
      );
    }
    features[name] = value === 'true';
  }
  return features;
}

/** Whether a `config/read` session-flag `features` table is exactly the runtime overrides. */
export function matchesCodexAppServerSessionFeatures(
  actual: Readonly<Record<string, unknown>>,
): boolean {
  const expected = codexAppServerSessionFeatureOverrides();
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => actual[key] === expected[key]);
}
