// ---------------------------------------------------------------------------
// Cloud pipeline runs on the managed host (CAN-6340, plan CP-43): what the
// `pipeline_*` managed routes share.
//
// Every route calls the web core operations a client would call, in
// process, as the connection's owner (`agentConnectionWebCoreSession`); the
// run service, its rollout flag and its owner policy stay with the web core.
// This connection's own policy still applies on top: a run's owner is an
// organization it must include, at the access the tool needs, and a
// connection limited to selected projects reaches no cloud run, which
// belongs to no project yet.
// ---------------------------------------------------------------------------

import 'server-only';
import type { z } from 'zod';
import {
  WORKER_PIPELINE_TERMINAL_STATUSES,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
} from '@canopy/protocol/canopy-core';
import { resolveBrandById } from '@/lib/brand';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { agentConnectionWebCoreSession } from '@/lib/web-core/in-process';
import {
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
} from '@/lib/web-core/operations';
import type { pipelineRunSchema } from '../../host-wire/content';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { iso, name } from '../remote/projection';
import {
  cloudProjectOrganizationId,
  resolveCloudOrganization,
  selectedCloudProjectIds,
} from './common';

type Failure = { ok: false; error: ToolError };
type CloudPipelineRun = z.infer<typeof pipelineRunSchema>;

const OUTPUT_TAIL_MAX_BYTES = 8192;
const TERMINAL: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_TERMINAL_STATUSES,
);
export const RUN_NOT_FOUND = 'This pipeline run was not found.';

/** The web core session for this call, or the refusal to answer. */
export async function cloudPipelineSession(
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true; session: WebCoreSession } | Failure> {
  if (selectedCloudProjectIds(context) !== null)
    return {
      ok: false,
      error: toolError(
        'project_not_selected',
        'This connection is limited to selected projects, and runs on this host belong to no project.',
      ),
    };
  const connection = await (context.db ?? prisma).agentConnection.findFirst({
    where: {
      externalId: context.connection.externalId,
      userId: context.user.id,
      status: 'ACTIVE',
    },
    select: { id: true, brand: true },
  });
  const brand = connection === null ? null : resolveBrandById(connection.brand);
  if (connection === null || brand === null)
    return {
      ok: false,
      error: toolError('unavailable', 'The connection is no longer active.'),
    };
  const session = await agentConnectionWebCoreSession({
    agentConnectionId: connection.id,
    userId: context.user.id,
    brandId: brand.id,
  });
  return session === null
    ? {
        ok: false,
        error: toolError('not_found', 'The owner could not be found.'),
      }
    : { ok: true, session };
}

/**
 * The run owner `organizationId` names, Personal when omitted, once this
 * connection may act on it at `access`: `personal` or `org:<id>`.
 */
export async function cloudRunOwner(
  context: ServerAuthorizedToolContext,
  organizationId: string | undefined,
  access: 'read' | 'write',
): Promise<{ ok: true; owner: string } | Failure> {
  const id =
    organizationId ?? (await cloudProjectOrganizationId(context, null));
  if (id === null)
    return {
      ok: false,
      error: toolError('not_found', 'This organization was not found.'),
    };
  const resolved = await resolveCloudOrganization(context, id, access);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    owner: resolved.organization.personal
      ? 'personal'
      : `org:${resolved.organization.externalId}`,
  };
}

/**
 * Whether this connection may reach a run of `owner` at `access`. A run
 * that recorded no owner is Personal, as the web core lists it.
 */
export async function cloudRunReachable(
  context: ServerAuthorizedToolContext,
  owner: string | null,
  access: 'read' | 'write',
): Promise<boolean> {
  const organizationId =
    owner === null || owner === 'personal'
      ? undefined
      : owner.slice('org:'.length);
  const resolved = await cloudRunOwner(context, organizationId, access);
  return resolved.ok && resolved.owner === (owner ?? 'personal');
}

/**
 * This connection's key for a keyed web core call: keys are the principal's,
 * so each connection's keys stay apart from the owner's other clients.
 */
export function cloudRunKey(
  context: ServerAuthorizedToolContext,
  idempotencyKey: string,
): string {
  return `mcp:${context.connection.externalId}:${idempotencyKey}`;
}

/** A web core refusal as this tool's error; anything else is unavailable. */
export function cloudRunToolError(
  error: unknown,
  options: { notFound: string; keyed: boolean },
): ToolError {
  if (!(error instanceof WebCoreError))
    return toolError('unavailable', 'Pipeline runs are unavailable.', {
      keyedMutation: options.keyed,
    });
  const { kind, message } = error.payload;
  switch (kind) {
    case 'not_found':
    case 'permission_denied':
    case 'unauthenticated':
      return toolError('not_found', options.notFound);
    case 'invalid_argument':
      return message === WEB_CORE_KEY_REUSED_MESSAGE
        ? toolError(
            'idempotency_conflict',
            'This idempotency key was used with different arguments.',
          )
        : toolError('invalid_argument', message);
    case 'already_exists':
    case 'conflict':
      return toolError('conflict', message);
    case 'failed_precondition':
      return toolError('failed_precondition', message);
    case 'capability_unavailable':
      return toolError(
        'capability_missing',
        'Pipeline runs are not available for this account.',
      );
    case 'resource_exhausted':
      return toolError('resource_exhausted', message);
    case 'cancelled':
      return toolError('cancelled', message);
    case 'deadline_exceeded':
    case 'unavailable':
      return toolError(kind, 'Pipeline runs are unavailable.', {
        keyedMutation: options.keyed,
      });
    case 'internal':
      return toolError('internal_error');
  }
}

export function cloudRunNotFound(): Failure {
  return { ok: false, error: toolError('not_found', RUN_NOT_FOUND) };
}

function trimUtf8Tail(value: string): { value: string; truncated: boolean } {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length <= OUTPUT_TAIL_MAX_BYTES)
    return { value, truncated: false };
  let start = encoded.length - OUTPUT_TAIL_MAX_BYTES;
  while (start < encoded.length) {
    const byte = encoded[start];
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) break;
    start += 1;
  }
  return {
    value: new TextDecoder().decode(encoded.subarray(start)),
    truncated: true,
  };
}

function stepProgress(
  detail: WorkerPipelineExecutionDetail | undefined,
): CloudPipelineRun['progress'] {
  if (detail === undefined) return null;
  const steps = detail.jobs.flatMap((job) =>
    job.variants.flatMap((variant) => variant.steps),
  );
  return {
    completedSteps: steps.filter(
      (step) => TERMINAL.has(step.status) || step.status === 'skipped',
    ).length,
    totalSteps: steps.length,
  };
}

/** A cloud project or task the run went to; none does yet. */
function cloudRunEntityId(id: string | null): string | null {
  return id !== null && isCanonicalUuid(id) ? id : null;
}

/**
 * A cloud run as the Tasks tools show a run. Its output stays in its step
 * logs, which the web shows; `outputTail` carries the run's error, if any.
 */
export function projectCloudRun(
  execution: WorkerPipelineExecution,
  detail?: WorkerPipelineExecutionDetail,
): CloudPipelineRun {
  const tail = trimUtf8Tail(execution.error ?? '');
  return {
    host: 'linux-managed',
    runId: execution.executionId,
    pipelineId: execution.pipelineId,
    projectId: cloudRunEntityId(execution.workspaceId),
    worktreeId: cloudRunEntityId(execution.worktreeId),
    pipelineName: name(execution.name, 'Pipeline', 200),
    status: execution.status,
    startedAt: iso(execution.startedAt),
    finishedAt: iso(execution.completedAt),
    progress: stepProgress(detail),
    outputTail: execution.error === null ? null : tail.value,
    outputTruncated: tail.truncated,
  };
}
