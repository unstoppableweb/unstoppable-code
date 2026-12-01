// ---------------------------------------------------------------------------
// The boot check (CAN-7958).
//
// `docker/start.mjs` runs it before starting the Next server, from the
// esbuild bundle `dist/env-check.mjs` (`pnpm run build:env-check`): the
// runner image has no TypeScript sources. It names every missing or invalid
// setting in one error, logs the active profile and the warnings, and never
// prints a setting's value.
//
// Its import closure is guarded by `docker/env-check-bundle.test.mjs`: this
// directory, zod, the flag override module and the flag registries.
// ---------------------------------------------------------------------------

import { flagsFileFindings } from '../feature-flags/overrides';
import {
  parseProfile,
  validateEnv,
  type EnvFinding,
  type EnvSource,
} from './env';
import {
  FLAGS_FILE_SETTING,
  PROFILE_SETTING,
  type Profile,
} from './env-schema';

export const CONFIGURATION_REFERENCE_URL =
  'docs/web-configuration-reference.md';

export interface BootCheckResult {
  readonly profile: Profile | null;
  readonly errors: readonly EnvFinding[];
  readonly warnings: readonly EnvFinding[];
}

/** Runs every boot rule for `env` without throwing or logging. */
export function checkBootEnv(env: EnvSource = process.env): BootCheckResult {
  const profile = parseProfile(env);
  if (profile === null) {
    return {
      profile,
      errors: [
        {
          setting: PROFILE_SETTING,
          reason: 'must be hosted or selfhost, or unset for hosted',
        },
      ],
      warnings: [],
    };
  }
  const { missing, invalid, warnings } = validateEnv(profile, env);
  const flags = flagsFileFindings(env);
  return {
    profile,
    errors: [
      ...missing,
      ...invalid,
      ...flags.errors.map((reason) => ({
        setting: FLAGS_FILE_SETTING,
        reason,
      })),
    ],
    warnings: [
      ...warnings,
      ...flags.warnings.map((reason) => ({
        setting: FLAGS_FILE_SETTING,
        reason,
      })),
    ],
  };
}

function formatFinding(finding: EnvFinding): string {
  return `${finding.setting} ${finding.reason}`;
}

export class BootEnvError extends Error {
  override readonly name = 'BootEnvError';
  constructor(
    readonly profile: Profile | null,
    readonly errors: readonly EnvFinding[],
  ) {
    super(
      `Invalid runtime configuration${profile ? ` for profile ${profile}` : ''}:\n` +
        errors.map((finding) => `  - ${formatFinding(finding)}`).join('\n') +
        `\nSee ${CONFIGURATION_REFERENCE_URL}.`,
    );
  }
}

/**
 * Throws a {@link BootEnvError} naming every problem, after writing the
 * active profile and each warning to `log`.
 */
export function assertBootEnv(
  env: EnvSource = process.env,
  log: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): BootCheckResult {
  const result = checkBootEnv(env);
  if (result.profile !== null) {
    log(`[env-check] profile: ${result.profile}`);
  }
  for (const warning of result.warnings) {
    log(`[env-check] warning: ${formatFinding(warning)}`);
  }
  if (result.errors.length > 0) {
    throw new BootEnvError(result.profile, result.errors);
  }
  return result;
}
