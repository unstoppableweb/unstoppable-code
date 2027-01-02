import { createHash } from 'node:crypto';
import {
  CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION,
  MCP_REMOVAL_GRANT,
  type CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  type CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  ConfirmMcpRemovalCredentialsRequest,
  McpRemovalCandidatesResult,
  McpRemovalSourceIdentity,
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
  InspectMcpRemovalRequest,
  InspectMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';

export function mcpRemovalStatePin(
  nonce: string,
  serverId: string,
  source: McpRemovalSourceIdentity | null,
  serverText: string | null,
  indexText: string | null,
  index: InspectMcpRemovalResult['index'],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        nonce,
        serverId,
        source && [
          source.device,
          source.inode,
          source.birth,
          source.modified,
          source.size,
        ],
        serverText,
        indexText,
        index,
      ]),
    )
    .digest('hex');
}

export interface CoreMcpRemovalHost {
  candidates(): Promise<McpRemovalCandidatesResult>;
  inspect(
    request: InspectMcpRemovalRequest,
    caller?: CanopyCallerDescriptor,
  ): Promise<InspectMcpRemovalResult & { statePin?: string }>;
  force(
    request: ForceMcpRemovalRequest,
    caller: CanopyCallerDescriptor,
    signal?: AbortSignal,
  ): Promise<ForceMcpRemovalResult>;
  confirmCredentials?(
    request: ConfirmMcpRemovalCredentialsRequest,
    caller: CanopyCallerDescriptor,
  ): Promise<ForceMcpRemovalResult>;
}

export function removalAuthorizationError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Device MCP forced removal requires authorization.',
    retry: { kind: 'never' },
  });
}

export function forcedRemovalError(error: unknown): CanopyOperationError {
  if (
    error instanceof CanopyOperationError &&
    error.payload.retry?.kind === 'never' &&
    (error.payload.code === undefined ||
      error.payload.code === 'core.catalog.mcpServer.removalUnavailable')
  )
    return error;
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'Device MCP removal could not be confirmed. Inspect removal before retrying.',
    retry: { kind: 'never' },
  });
}

export function createCoreMcpRemovalHandlers(host: CoreMcpRemovalHost): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS
  >;
  daemonInstructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.mcpServer.removal.candidates': () => host.candidates(),
      'core.catalog.mcpServer.removal.inspect': async (request, context) => {
        let answer: Awaited<ReturnType<CoreMcpRemovalHost['inspect']>>;
        try {
          answer = await host.inspect(
            { serverId: request.serverId },
            context.caller,
          );
        } catch {
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.inspectionUnavailable',
            message:
              'Device MCP removal inspection is unavailable. No removal was attempted.',
            retry: { kind: 'same_request' },
          });
        }
        const { statePin, ...result } = answer;
        return request.revision ===
          CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION &&
          statePin !== undefined
          ? { ...result, statePin }
          : result;
      },
    },
    instructions: {
      'core.catalog.mcpServer.removal.force': async (request, context) => {
        if (!context.caller.grants.includes(MCP_REMOVAL_GRANT))
          throw removalAuthorizationError();
        try {
          return await host.force(
            {
              serverId: request.serverId,
              mode: request.mode,
              ...(request.finishUninstall ? { finishUninstall: true } : {}),
              ...(request.inspectedState
                ? { inspectedState: request.inspectedState }
                : { recoveryId: request.recoveryId }),
            },
            context.caller,
            context.signal,
          );
        } catch (error) {
          throw forcedRemovalError(error);
        }
      },
    },
    daemonInstructions: {
      'core.catalog.mcpServer.removal.confirmCredentials': async (
        request,
        context,
      ) => {
        if (!context.caller.grants.includes(MCP_REMOVAL_GRANT))
          throw removalAuthorizationError();
        if (!host.confirmCredentials)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Device MCP removal confirmation is not served here.',
            retry: { kind: 'never' },
          });
        try {
          return await host.confirmCredentials(
            { serverId: request.serverId, recoveryId: request.recoveryId },
            context.caller,
          );
        } catch (error) {
          throw forcedRemovalError(error);
        }
      },
    },
  };
}
