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

/*
 * Claude worker runtime folders on core-daemon (CAN-9909 W-a1', folder
 * custody), on macOS, Linux and Windows. The daemon resolves, creates,
 * writes and removes each worker's folder; only the launching desktop's
 * proven peer may call, and the writer refuses (nothing written) on a host
 * whose compiled row does not name the daemon.
 */

function hostPlatform(): StorageHostPlatform {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    // An unknown host decides the row as written (writer-authority).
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

/**
 * Every failure is typed: a row refusal never retries, a missing folder
 * neither. `failed` is what the call couldn't do (docs/ux-writing/errors.md).
 */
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
      // The rows refusing the daemon is not transient on this host.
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
  /** Tests only: the compiled storage rows otherwise. */
  rows?: readonly StorageOwnershipRow[],
  /** Decides a row scoped by platform; this host's unless given. */
  platform: StorageHostPlatform = hostPlatform(),
  /** Tests only: the rename and backoff a replace uses. */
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

/**
 * What the daemon composes: the module, the grant only the launching
 * desktop's proven peer gets (`connectionCaller`), and the operations bound
 * to an interface lease.
 */
export const daemonClaudeWorkerRuntime = {
  create: createDaemonClaudeWorkerRuntime,
  callerGrants: [CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host],
  operations: Object.keys(
    CORE_AGENT_CLAUDE_WORKER_RUNTIME_INSTRUCTION_DEFINITIONS,
  ),
} as const;
