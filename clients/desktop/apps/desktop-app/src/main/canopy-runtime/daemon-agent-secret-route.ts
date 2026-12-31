import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  AGENT_SECRET_HOST_GRANT,
  CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS as definitions,
  CORE_AGENT_SECRET_OPERATIONS,
} from '@canopy/protocol/canopy-core';

import type { z } from 'zod';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

export const DAEMON_AGENT_SECRET_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
type Operation = keyof typeof definitions;
export type AgentSecretCall = {
  [K in Operation]: {
    operation: K;
    params: z.input<(typeof definitions)[K]['params']>;
  };
}[Operation];

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Secret request unavailable.',
    retry: { kind: 'never' },
  });
}

function preserved(error: unknown): CanopyOperationError {
  const kind =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload.kind
      : undefined;
  if (kind === 'permission_denied')
    return new CanopyOperationError({
      kind,
      message: 'Secret request refused.',
      retry: { kind: 'never' },
    });
  if (kind === 'invalid_argument')
    return new CanopyOperationError({
      kind,
      message: 'Invalid secret selection.',
      retry: { kind: 'never' },
    });
  return unavailable();
}

let route: ElectronDaemonRouteSessions<ElectronDaemonClient> | undefined;
function sessions(): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  route ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [...CORE_AGENT_SECRET_OPERATIONS],
    clientInstanceId: 'electron-main:agent-secrets',
    grants: [AGENT_SECRET_HOST_GRANT],
    rpcTimeoutMs: 15_000,
    selected: () =>
      DAEMON_AGENT_SECRET_PLATFORMS[hostPlatformOperatingSystem()],
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () => undefined,
      noteFallback: () => undefined,
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
    unavailable,
    notOffered: unavailable,
  });
  return route;
}

export async function daemonKeepsSecretsFromSchedules(): Promise<boolean> {
  try {
    return await sessions().run('core.agent.secretGuard.sync', (session) =>
      Promise.resolve(
        (session.manifest.schemaRevisions?.get('core.agent.secretGuard.sync') ??
          1) >= CORE_AGENT_SECRET_GUARD_SCHEDULES_REVISION,
      ),
    );
  } catch (error) {
    throw preserved(error);
  }
}

export async function sendAgentSecretCall(
  call: AgentSecretCall,
): Promise<unknown> {
  try {
    if (!definitions[call.operation].params.safeParse(call.params).success)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid secret selection.',
        retry: { kind: 'never' },
      });
    return await sessions().run(
      call.operation,
      (session, options): Promise<unknown> => {
        switch (call.operation) {
          case 'core.agent.secretRequest.open':
            return session.instruction(
              'core.agent.secretRequest.open',
              call.params,
              options,
            );
          case 'core.agent.secretRequest.submit':
            return session.instruction(
              'core.agent.secretRequest.submit',
              call.params,
              options,
            );
          case 'core.agent.secretRequest.take':
            return session.instruction(
              'core.agent.secretRequest.take',
              call.params,
              options,
            );
          case 'core.agent.secretRequest.commit':
            return session.instruction(
              'core.agent.secretRequest.commit',
              call.params,
              options,
            );
          case 'core.agent.secretRequest.decline':
            return session.instruction(
              'core.agent.secretRequest.decline',
              call.params,
              options,
            );
          case 'core.agent.secretRequest.close':
            return session.instruction(
              'core.agent.secretRequest.close',
              call.params,
              options,
            );
          case 'core.agent.managedSecrets.attach':
            return session.instruction(
              'core.agent.managedSecrets.attach',
              call.params,
              options,
            );
          case 'core.agent.managedSecrets.restart':
            return session.instruction(
              'core.agent.managedSecrets.restart',
              call.params,
              options,
            );
          case 'core.agent.secretGuard.sync':
            return session.instruction(
              'core.agent.secretGuard.sync',
              call.params,
              options,
            );
        }
      },
    );
  } catch (error) {
    throw preserved(error);
  }
}
