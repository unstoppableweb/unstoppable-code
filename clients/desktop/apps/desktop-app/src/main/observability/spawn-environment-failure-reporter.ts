import { createAppError } from '@canopy/protocol/app-errors';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  registerSpawnEnvironmentFailureReporter,
  type SpawnEnvironmentFailure,
} from '../pipelines/config-paths';
import { logMainProcessWarn } from '../lib/main-process-logging';

function spawnEnvironmentFailureSource(
  failure: Pick<SpawnEnvironmentFailure, 'source' | 'code'>,
): string {
  return `spawn-env.${failure.source}.${failure.code}`;
}

function reportSpawnEnvironmentFailure(
  failure: SpawnEnvironmentFailure,
): boolean {
  if (failure.firstAttempt) {
    logMainProcessWarn(
      '[spawn-env] Spawns are starting without a stored environment part',
      { source: failure.source, code: failure.code },
    );
  }
  const report = reportMainAppError(
    createAppError('external.service_unavailable', {
      source: spawnEnvironmentFailureSource(failure),
    }),
  );
  return report !== undefined && report.disposition !== 'none';
}

export function initializeSpawnEnvironmentFailureReporting(): void {
  registerSpawnEnvironmentFailureReporter(reportSpawnEnvironmentFailure);
}
