import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostPlanGetInput,
  HostPlanGetResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  planGetResultSchema,
  type PlanDetail,
} from '@canopy/protocol/portable-tasks';
import type { RemoteControlPlanDetail } from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import { resolveRemoteEntity } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { TOOL_RESULT_MAX_BYTES, toolError } from '../../tool-errors';
import { iso, name, remoteNotFound } from './projection';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  desktopRpcMetadata,
  remoteControlReadFailure,
  remoteHostReads,
  requireActiveRemote,
} from './target';

const SUCCESS_TEXT = 'Loaded plan details.';
const MAX_CONTENT_BYTES = 49_152;

type PlanRpcMetadata = {
  source: 'live';
  observationKind: 'desktop_rpc';
  observedAt: string | null;
  repliedAt: string;
};

type PlanGetInput = HostPlanGetInput;
type PlanGetOutput = z.infer<typeof planGetResultSchema>;

function validRevision(value: number | undefined): number | null {
  return value !== undefined &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : null;
}

function utf8CodePointLength(value: string): number {
  const codePoint = value.codePointAt(0) ?? 0;
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function utf8Prefix(
  value: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  let content = '';
  let byteLength = 0;
  for (const character of value) {
    const nextByteLength = utf8CodePointLength(character);
    if (byteLength + nextByteLength > maxBytes) {
      return { content, truncated: true };
    }
    content += character;
    byteLength += nextByteLength;
  }
  return { content, truncated: false };
}

function fitContentToResult(
  value: string,
  buildOutput: (
    content: string,
    truncated: boolean,
  ) => {
    plan: PlanDetail;
    source: 'live';
    observationKind: 'desktop_rpc';
    observedAt: string | null;
    repliedAt: string;
  },
  host?: string,
): { content: string; truncated: boolean } {
  const capped = utf8Prefix(value, MAX_CONTENT_BYTES);
  const fits = (content: string, truncated: boolean): boolean => {
    const output = buildOutput(content, truncated);
    const structuredContent =
      host === undefined
        ? output
        : {
            ...output,
            host,
            plan: { ...output.plan, host },
          };
    return (
      Buffer.byteLength(
        JSON.stringify({
          content: [{ type: 'text', text: SUCCESS_TEXT }],
          structuredContent,
          isError: false,
        }),
        'utf8',
      ) <= TOOL_RESULT_MAX_BYTES
    );
  };

  if (fits(capped.content, capped.truncated)) return capped;

  const codePoints = Array.from(capped.content);
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(codePoints.slice(0, middle).join(''), true)) low = middle;
    else high = middle - 1;
  }
  return { content: codePoints.slice(0, low).join(''), truncated: true };
}

function projectDetail(
  plan: RemoteControlPlanDetail,
  input: {
    planId: string;
    projectId: string;
    worktreeId: string;
  },
  metadata: PlanRpcMetadata,
): (
  content: string,
  truncated: boolean,
) => {
  plan: PlanDetail;
  source: 'live';
  observationKind: 'desktop_rpc';
  observedAt: string | null;
  repliedAt: string;
} {
  const summary = {
    planId: input.planId,
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    title: name(plan.title, 'Untitled plan', 300),
    status: name(plan.status, 'unknown', 64),
    reviewStatus:
      typeof plan.reviewStatus === 'string'
        ? name(plan.reviewStatus, 'unknown', 64)
        : null,
    updatedAt: iso(plan.updatedAt),
  };
  const revisionNumber =
    validRevision(plan.revisionNumber) ??
    validRevision(plan.latestRevisionNumber);
  return (content, truncated) => ({
    plan: {
      ...summary,
      content,
      truncated,
      revisionNumber,
      approvedAt: iso(plan.approvedAt),
      dismissedAt: iso(plan.dismissedAt),
    },
    ...metadata,
  });
}

/** Shared plan details core for the legacy and host-selected tools. */
async function planGet(
  input: PlanGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<PlanGetOutput>> {
  try {
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      remote,
      true,
    );
    if (!resolved.ok) return resolved;
    const target = resolved.target;
    if (target.taskKind === 'work_entry' && target.localWorktreeId !== null) {
      return {
        ok: false,
        error: toolError('invalid_argument', 'This task has no repository.'),
      };
    }

    const worktreeLocalId = target.localWorktreeId;
    if (worktreeLocalId === null || target.worktreeId === null) {
      return remoteNotFound();
    }
    const identity = await resolveRemoteEntity(context, remote, {
      entityKind: 'PLAN',
      externalId: input.planId,
    });
    if (
      identity === null ||
      identity.parentNamespace !==
        JSON.stringify(['plan', target.localWorkspaceId, worktreeLocalId])
    ) {
      return remoteNotFound();
    }

    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    const hostReads = await remoteHostReads(remote);
    if (!hostReads.ok) return hostReads;
    const loaded = await hostReads.reads.plan({
      projectId: target.localWorkspaceId,
      worktreeId: worktreeLocalId,
      planId: identity.localId,
    });
    if (!loaded.ok) {
      return await remoteControlReadFailure(remote, loaded.status);
    }
    const repliedAt = new Date();
    const plan = loaded.plan;
    if (
      plan.workspaceLocalId !== target.localWorkspaceId ||
      plan.worktreeLocalId !== worktreeLocalId ||
      plan.planId !== identity.localId
    ) {
      return remoteNotFound();
    }
    const metadata = desktopRpcMetadata(iso(plan.updatedAt), repliedAt);
    if (
      metadata.source !== 'live' ||
      metadata.observationKind !== 'desktop_rpc'
    ) {
      throw new Error('Unexpected metadata for a plan read.');
    }
    const buildOutput = projectDetail(
      plan,
      {
        planId: input.planId,
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      },
      metadata,
    );
    const fitted = fitContentToResult(plan.content, buildOutput, input.host);
    return {
      ok: true,
      output: buildOutput(fitted.content, fitted.truncated),
      text: SUCCESS_TEXT,
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Plan details could not be loaded.'),
    };
  }
}

export const connectedPlanGetRoute: ConnectedHostRoute<
  HostPlanGetInput,
  HostPlanGetResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await planGet(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        host: input.host,
        plan: { ...outcome.output.plan, host: input.host },
        ...projectContentMetadata(outcome.output),
      },
      text: outcome.text,
    };
  },
};
