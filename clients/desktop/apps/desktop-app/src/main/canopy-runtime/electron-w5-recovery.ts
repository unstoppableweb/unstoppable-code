import { app } from 'electron';
import { join, resolve } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { daemonName } from '@canopy/protocol/brand';
import { CoreW5MaintenanceRequestSchema } from '@canopy/protocol/canopy-core';
import { W5BackupRecoveryError } from '@canopy/core-runtime/node/w5/backup';
import {
  executeW5Recovery,
  prepareW5Recovery,
  type W5RecoveryHostOptions,
  launcherStorageOverride,
} from '@canopy/core-client/node';
import {
  createOwnedChildServices,
  hostPlatformOperatingSystem,
} from '@canopy/core-platform';
import { getW5RecoveryPlatform } from './w5-recovery-platform';
import { getCanopyRuntimeMode } from '@canopy/desktop-shared/canopy-paths';
import {
  getBundledBinDir,
  getEnhancedEnv,
} from '@canopy/desktop-shared/pipelines/config-paths';
import {
  W5MaintenanceDecisionError,
  type W5MaintenanceRequest,
  type W5MaintenanceResult,
} from '@canopy/core-runtime/node/w5/maintenance-types';

/** Native launch adapter only; no canonical writer, bootstrap host or fallback. */
async function recoveryHost(dataRoot: string): Promise<W5RecoveryHostOptions> {
  const os = hostPlatformOperatingSystem();
  const { platform, ownedChildPath } = await getW5RecoveryPlatform();
  const name = `${daemonName(BRAND)}${os === 'win32' ? '.exe' : ''}`;
  const executable = app.isPackaged
    ? join(getBundledBinDir(), name)
    : resolve('dist/core-daemon', name);
  const source = getEnhancedEnv();
  const environment = {
    ...platform.supervision.childEnvironment({ source }),
  };
  for (const name of ['CANOPY_DATA_DIR', 'CANOPY_SECURE_DATA_DIR']) {
    const value = launcherStorageOverride(source, name, os);
    if (value) environment[name] = resolve(value);
  }
  const children = createOwnedChildServices({
    os,
    // win32: the daemon host's selection, which maps the checkout's arch folder.
    nativePath:
      os === 'win32'
        ? (ownedChildPath ?? '')
        : app.isPackaged
          ? join(process.resourcesPath, 'cli/core-owned-child.node')
          : resolve(
              '.cache/native-owned-child',
              `${os}-${process.arch}`,
              'core-owned-child.node',
            ),
  });
  return {
    dataRoot,
    runtimeMode: app.isPackaged ? getCanopyRuntimeMode() : 'dev',
    executable,
    environment,
    children,
    endpointFor: (name) =>
      platform.endpoints.address({ dataRoot, endpointName: name }).path,
    platform: os,
  };
}

export async function prepareElectronW5Recovery(
  dataRoot: string,
): Promise<void> {
  await prepareW5Recovery(await recoveryHost(dataRoot));
}

export async function runElectronW5Maintenance(
  dataRoot: string,
  request: W5MaintenanceRequest,
  signal: AbortSignal,
): Promise<W5MaintenanceResult> {
  const reply = await executeW5Recovery({
    ...(await recoveryHost(dataRoot)),
    request: CoreW5MaintenanceRequestSchema.parse(request),
    signal,
  });
  if (reply.state === 'complete') return reply.result;
  if (reply.state === 'recovery-required')
    throw new W5BackupRecoveryError(reply.commitId);
  const failure = Object.assign(new Error('Recovery was refused.'), {
    reason: reply.reason,
    ...(reply.state === 'refused' && reply.decision !== undefined
      ? { decision: reply.decision }
      : {}),
  });
  if (reply.state === 'stopped')
    throw new W5MaintenanceDecisionError(
      reply.results,
      failure,
      reply.diagnosis,
    );
  throw failure;
}
