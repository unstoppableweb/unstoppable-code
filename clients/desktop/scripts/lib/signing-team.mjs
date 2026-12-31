import { MIGRATION_SIGNING_PATTERNS } from '../../packages/core-runtime/src/node/vault/migration-evidence.ts';

/**
 * CAN-9055: the launcher's signing team a release build compiles in, for the
 * daemon and Electron main alike; empty for a development build or unset.
 * Its own module so electron.vite.config.ts can bundle it.
 */
export function compiledSigningTeamId(env = process.env) {
  if ((env.CANOPY_BUILD_ID ?? '') === '') return '';
  const teamId = env.CANOPY_SIGNING_TEAM_ID ?? '';
  if (teamId !== '' && !MIGRATION_SIGNING_PATTERNS.teamId.test(teamId))
    throw new Error(
      `CANOPY_SIGNING_TEAM_ID must match ${MIGRATION_SIGNING_PATTERNS.teamId}; found ${JSON.stringify(teamId)}.`,
    );
  return teamId;
}
