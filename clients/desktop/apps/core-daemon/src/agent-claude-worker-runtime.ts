import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  ClaudeWorkerRuntimeMissingError,
  createClaudeWorkerRuntimeFiles,
  type ClaudeWorkerRuntimeFilesOptions,
} from '@canopy/core-runtime/node/agent/claude-worker-runtime-files';
import {
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS,
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

function hostPlatform(): StorageHostPlatform {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop keeps Claude worker folders.',
      retry: { kind: 'never' },
    });
}

function failure(error: unknown, failed: string): CanopyOperationError {
  if (error instanceof ClaudeWorkerRuntimeMissingError)
    return new CanopyOperationError(
      {
        kind: 'not_found',
        code: 'core.agent.claudeWorkerRuntime.notFound',
        message: `${failed} Its folder was already removed.`,
        retry: { kind: 'never' },
      },
      error,
    );
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.claudeWorkerRuntime.unavailable',
      message:
        error instanceof StorageWriteRefusedError
          ? `${failed} This device doesn't keep Claude worker folders in the background service.`
          : failed,
      retry: {
        kind:
          error instanceof StorageWriteRefusedError ? 'never' : 'same_request',
      },
    },
    error,
  );
}

function createDaemonClaudeWorkerRuntime(
  dataRoot: string,
  rows?: readonly StorageOwnershipRow[],
  platform: StorageHostPlatform = hostPlatform(),
  io: Pick<ClaudeWorkerRuntimeFilesOptions, 'rename' | 'sleep'> = {},
): { readonly module: RuntimeModule } {
  const files = createClaudeWorkerRuntimeFiles({
    dataRoot,
    platform,
    ...(rows && { rows }),
    ...io,
  });
  const module = defineRuntimeModule({
    name: 'core.agent.claudeWorkerRuntime',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.agent.claudeWorkerRuntime.create': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          try {
            return {
              runtimeDir: await files.create(params.runtimeId, {
                signal: context.signal,
              }),
            };
          } catch (error) {
            throw failure(error, "Couldn't create the Claude worker's folder.");
          }
        },
        'core.agent.claudeWorkerRuntime.write': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          try {
            return {
              written: await files.write(params.runtimeId, params.files, {
                signal: context.signal,
              }),
            };
          } catch (error) {
            throw failure(error, "Couldn't write the Claude worker's files.");
          }
        },
        'core.agent.claudeWorkerRuntime.remove': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          try {
            await files.remove(params.runtimeId, { signal: context.signal });
            return {};
          } catch (error) {
            throw failure(error, "Couldn't remove the Claude worker's folder.");
          }
        },
      },
      streams: {},
    },
  });
  return { module };
}

export const daemonClaudeWorkerRuntime = {
  create: createDaemonClaudeWorkerRuntime,
  callerGrants: [CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host],
  operations: Object.keys(
    CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
  ),
} as const;
