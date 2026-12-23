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

// The daemon commits to the source identity and both exact documents. The
// nonce keeps the pin distinct across inspections. It is never a force input.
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
  /** `signal` ends any wait before the first effect, never an effect. */
  force(
    request: ForceMcpRemovalRequest,
    caller: CanopyCallerDescriptor,
    signal?: AbortSignal,
  ): Promise<ForceMcpRemovalResult>;
  /** The daemon-only confirm step (CAN-10223); absent on other hosts. */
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

/**
 * A host's typed refusal passes through when it fits the force error schema
 * (retry `never`, no code or `removalUnavailable`); anything else is the
 * generic unconfirmed answer, so no path, document or parser detail leaks.
 */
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

/** No policy or storage duplicate: the host retains one repository and OAuth owner. */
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
        // Protocol rule 5: only a revision-2 caller gets the pin. Any other
        // caller gets the exact version-1 result.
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
        // Also guard direct handler use; request fields can never confer this grant.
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
