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
  /** Absolute deadline shared by every step in one create operation. */
  deadline?: Date;
  /**
   * A failed command never applied its write. When set, a later call (never
   * the one that just submitted it) retries under the next attempt ID, so a
   * failure is not replayed forever. Only for a freshly rebuilt payload whose
   * repeat the desktop deduplicates or rejects safely.
   */
  retryFailedAttempts?: boolean;
  /** Inspect an existing command only; never create or retry an attempt. */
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
      /** The command row is absent or mismatched, so delivery is unknowable. */
      outcomeUnknown?: true;
      /** The command belongs to a previous session; it must never be re-enqueued. */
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

/** Refuse writes unless the computer was online when the call resolved it. */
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

/** Resolve organization write policy after the caller resolves a project identity. */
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

/**
 * Runs one deterministic write step over the computer's direct session. A
 * step is recorded before it is sent and never replayed with an unknown
 * outcome; see `runDirectWriteStep`.
 */
export function runRemoteWriteCommandStep(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: RemoteWriteCommandStepInput,
): Promise<RemoteWriteCommandResult> {
  return runDirectWriteStep(context, remote, input);
}

/** Make a finished pending write claim immediately resumable without dropping progress. */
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
