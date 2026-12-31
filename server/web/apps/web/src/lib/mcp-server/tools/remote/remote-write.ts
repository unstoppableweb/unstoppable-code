import type { RemoteControlCommandType } from '@canopy/protocol/remote-control/shell';
import type { AgentProject } from '@/lib/mcp-server/remotes/reads';
import { prisma } from '@/lib/prisma';
import { resolveOrganizationTarget } from '../../organization-target';
import type { RemoteResolution, ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { runDirectWriteStep } from './direct-writes';

export type RemoteProjectWriteAuthorization =
  | { ok: true }
  | { ok: false; error: ToolError };

export type RemoteWriteCommandStepInput = {
  toolName: string;
  operationKey: string;
  claimToken: string;
  stepKey: string;
  type: RemoteControlCommandType;
  target?: unknown;
  payload: unknown;
  deadline?: Date;
  retryFailedAttempts?: boolean;
  reconcileOnly?: boolean;
};

export type RemoteWriteCommandResult =
  | {
      kind: 'completed';
      commandId: string;
      attempt: number;
      response: unknown;
    }
  | {
      kind: 'pending';
      commandId: string;
      attempt: number;
      delivered: boolean;
      outcomeUnknown?: true;
      sessionChanged?: true;
    }
  | {
      kind: 'undelivered';
      commandId: string;
      attempt: number;
      response: unknown;
    }
  | {
      kind: 'failed';
      commandId: string;
      attempt: number;
      delivered: boolean;
      response: unknown;
    };

export function resolveActiveRemoteForWrite(
  remote: ResolvedRemote,
): RemoteResolution {
  if (remote.connection !== 'active') {
    const error = toolError(
      'host_offline',
      'This host must be online to accept writes.',
    );
    if (remote.lastSeenAt !== null) {
      error.lastSeenAt = remote.lastSeenAt.toISOString();
    }
    return { ok: false, error };
  }
  return { ok: true, remote };
}

export async function authorizeRemoteProjectWrite(
  context: ServerAuthorizedToolContext,
  project: AgentProject,
): Promise<RemoteProjectWriteAuthorization> {
  if (project.ownerOrganizationId === null) return { ok: true };
  return resolveOrganizationTarget(context, project.ownerOrganizationId, {
    access: 'write',
    minRole: null,
  });
}

export function runRemoteWriteCommandStep(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: RemoteWriteCommandStepInput,
): Promise<RemoteWriteCommandResult> {
  return runDirectWriteStep(context, remote, input);
}

export async function releaseRemoteWriteClaim(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; operationKey: string; claimToken: string },
): Promise<void> {
  const db = context.db ?? prisma;
  await db.agentCloudWriteReceipt.updateMany({
    where: {
      agentConnectionId: context.connection.id,
      toolName: input.toolName,
      operationKey: input.operationKey,
      status: 'PENDING',
      claimToken: input.claimToken,
    },
    data: { claimedAt: new Date(0) },
  });
}
