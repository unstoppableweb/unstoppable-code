import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  type CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_RESUME_QUEUE_OPERATIONS,
  CORE_AGENT_USAGE_LIMIT_GRANTS,
  CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_USAGE_LIMIT_OPERATIONS,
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
  type ElectronDaemonRouteSessionOptions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';

type Definitions = typeof CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS;
type ResumeQueueOperations =
  keyof typeof CORE_AGENT_RESUME_QUEUE_INSTRUCTION_DEFINITIONS;
export type UsageLimitOperation = Exclude<
  keyof Definitions,
  ResumeQueueOperations
>;

export type UsageLimitCall = {
  [N in UsageLimitOperation]: {
    readonly operation: N;
    readonly params: z.input<Definitions[N]['params']>;
  };
}[UsageLimitOperation];

export const DAEMON_USAGE_LIMITED_CHATS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const DAEMON_USAGE_LIMITED_CHATS_CALL_TIMEOUT_MS = 30_000;

const NOT_SAVED = "Couldn't update interrupted chats.";

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unavailable',
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export interface DaemonUsageLimitedChatsRouteOptions {
  readonly reachable: () => boolean;
  readonly send: (call: UsageLimitCall) => Promise<unknown>;
}

export function createDaemonUsageLimitedChatsRoute(
  options: DaemonUsageLimitedChatsRouteOptions,
): (call: UsageLimitCall) => Promise<unknown> {
  const platform = hostPlatform();
  return async (call) => {
    if (platform === null || !DAEMON_USAGE_LIMITED_CHATS_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} This device doesn't support the background service.`,
        retry: { kind: 'never' },
      });
    if (!options.reachable())
      throw unavailable(`${NOT_SAVED} The background service isn't running.`);
    const parsed = CORE_AGENT_USAGE_LIMIT_INSTRUCTION_DEFINITIONS[
      call.operation
    ].params.safeParse(call.params);
    if (!parsed.success)
      throw new CanopyOperationError(
        {
          kind: 'invalid_argument',
          message: `${NOT_SAVED} A chat's details are outside the allowed limits.`,
          retry: { kind: 'never' },
        },
        parsed.error,
      );
    return options.send(call);
  };
}

export function usageLimitedChatsSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): (call: UsageLimitCall) => Promise<unknown> {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: DAEMON_USAGE_LIMITED_CHATS_CALL_TIMEOUT_MS,
    ...host,
    operations: CORE_AGENT_USAGE_LIMIT_OPERATIONS.filter(
      (operation) => !CORE_AGENT_RESUME_QUEUE_OPERATIONS.includes(operation),
    ),
    clientInstanceId: 'electron-main:usage-limited-chats',
    grants: [CORE_AGENT_USAGE_LIMIT_GRANTS.host],
    unavailable: (busy) =>
      unavailable(
        `${NOT_SAVED} The background service isn't available now.`,
        busy,
      ),
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: `${NOT_SAVED} The background service is from an older version. Quit and reopen the app.`,
        retry: { kind: 'never' },
      }),
  });
  return async (call) => {
    const deadline = AbortSignal.timeout(
      DAEMON_USAGE_LIMITED_CHATS_CALL_TIMEOUT_MS,
    );
    for (;;) {
      try {
        return await sessions.run(
          call.operation,
          (session, options): Promise<unknown> => {
            switch (call.operation) {
              case 'core.agent.usageLimit.list':
                return session.instruction(
                  'core.agent.usageLimit.list',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.hasCodexAuthenticationGrant':
                return session.instruction(
                  'core.agent.usageLimit.hasCodexAuthenticationGrant',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.record':
                return session.instruction(
                  'core.agent.usageLimit.record',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.recordInterrupted':
                return session.instruction(
                  'core.agent.usageLimit.recordInterrupted',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.claimAutoArm':
                return session.instruction(
                  'core.agent.usageLimit.claimAutoArm',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.releaseAutoArm':
                return session.instruction(
                  'core.agent.usageLimit.releaseAutoArm',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.suppressAccountProxyRecovery':
                return session.instruction(
                  'core.agent.usageLimit.suppressAccountProxyRecovery',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.clear':
                return session.instruction(
                  'core.agent.usageLimit.clear',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.clearAuthentication':
                return session.instruction(
                  'core.agent.usageLimit.clearAuthentication',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.recordCodexAuthenticationGrant':
                return session.instruction(
                  'core.agent.usageLimit.recordCodexAuthenticationGrant',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.revokeCodexAuthenticationGrant':
                return session.instruction(
                  'core.agent.usageLimit.revokeCodexAuthenticationGrant',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.claimCodexAuthenticationResume':
                return session.instruction(
                  'core.agent.usageLimit.claimCodexAuthenticationResume',
                  call.params,
                  options,
                );
              case 'core.agent.usageLimit.clearCodexAuthenticationResumeClaim':
                return session.instruction(
                  'core.agent.usageLimit.clearCodexAuthenticationResumeClaim',
                  call.params,
                  options,
                );
            }
          },
        );
      } catch (error) {
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        )
          throw error;
      }
    }
  };
}

let route: ((call: UsageLimitCall) => Promise<unknown>) | undefined;

export function sendUsageLimitedChatsCall(
  call: UsageLimitCall,
): Promise<unknown> {
  route ??= createDaemonUsageLimitedChatsRoute({
    reachable: () => !getElectronDaemonHealth().isLatched(),
    send: usageLimitedChatsSender({
      selected: () => true,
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
    }),
  });
  return route(call);
}
