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
