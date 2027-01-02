import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import { createDataRootDisabledPolicyReader } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import type {
  DaemonClaudeLoginChecks,
  DaemonClaudeTurnCustodyDeps,
} from './agent-self-custody-claude';
import { createDaemonStandInKey } from './agent-stand-in-key';
import { createNoAppAnswerer, type NoAppAnswerer } from './no-app-answers';
import { createNoAppClaudeSignIn } from './no-app-claude-sign-in';
import { createNoAppReaders } from './no-app-readers';
import { readSavedPluginDefaults } from './no-app-setup';
import type { DaemonClaudeSignInPort } from './provider-auth-claude-status';
import { serviceLastOwnerFileOf } from './service-last-owner';

export type DaemonNoAppDeps = Pick<
  DaemonClaudeTurnCustodyDeps,
  | 'cloudAccount'
  | 'dataRoot'
  | 'deviceGatewayOnlyMode'
  | 'environment'
  | 'os'
  | 'secureDataRoot'
  | 'workOwnership'
> & { readonly claudeStatus: Partial<DaemonClaudeSignInPort> };

export function createDaemonNoAppAnswerer(
  deps: DaemonNoAppDeps,
  checks: Pick<DaemonClaudeLoginChecks, 'requireRoute' | 'requireLoginFile'>,
): NoAppAnswerer | undefined {
  const { claudeStatus, dataRoot, environment, secureDataRoot } = deps;
  if (secureDataRoot === undefined) return undefined;
  const probeSignIn = claudeStatus.probeSignIn?.bind(claudeStatus);
  return createNoAppAnswerer(
    createNoAppReaders({
      dataRoot,
      environment,
      cloudAccount: deps.cloudAccount,
      deviceGatewayOnlyMode: deps.deviceGatewayOnlyMode,
      workOwnership: deps.workOwnership,
      digestKey: createDaemonStandInKey({
        secureDataRoot,
        secureFiles: hostPlatformServices(
          createPlatformEndpointServices(hostPlatformOperatingSystem()),
        ).secureFiles,
      }),
      lastApp: () =>
        serviceLastOwnerFileOf(secureDataRoot)?.read() ??
        Promise.resolve({ kind: 'started_by_app' }),
      brandEnvPrefixes: [],
      windows: deps.os === 'win32',
      readPreferences: () => readSavedPluginDefaults(dataRoot),
      readDisabledPolicy: () =>
        createDataRootDisabledPolicyReader({
          dataRoot,
          environment: environment(),
        })(),
      ...(probeSignIn && {
        claudeSignIn: createNoAppClaudeSignIn({
          checks,
          probeSignIn,
          environment,
        }),
      }),
    }),
  );
}
