import { randomUUID } from 'node:crypto';
import {
  projectUpdateInputSchema,
  projectUpdateResultSchema,
  type ProjectUpdateInput,
  type ProjectUpdateResult,
} from '@canopy/protocol/portable-tasks';
import {
  getWorkspaceSettings,
  updateWorkspaceSettings,
  type CloudWorkspaceSettingsPatch,
} from '@/lib/cloud/cloud-service';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { parseWorkspaceSettingsPatch } from '@/lib/cloud/workspace-settings-input';
import { prisma } from '@/lib/prisma';
import { type ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  cloudProjectKind,
  cloudSafeName,
  mapCloudReadError,
  resolveCloudProjectForWrite,
} from './common';
const PROJECT_NOT_FOUND = 'This project was not found.';
const PROJECT_UNAVAILABLE = 'The project could not be updated.';

function writeError(error: unknown): ToolError {
  if (error instanceof CloudLifecycleConflictError) {
    return toolError('conflict', 'The project changed during this update.');
  }
  try {
    return mapCloudReadError(error, {
      notFound: PROJECT_NOT_FOUND,
      unavailable: PROJECT_UNAVAILABLE,
    });
  } catch {
    return toolError('unavailable', PROJECT_UNAVAILABLE);
  }
}

function projectUpdateOutput(input: {
  projectId: string;
  organizationId: string;
  name: string;
  kind: ProjectUpdateResult['project']['kind'];
  observedAt: Date;
}): ProjectUpdateResult {
  const observedAt = input.observedAt.toISOString();
  return {
    project: {
      projectId: input.projectId,
      organizationId: input.organizationId,
      remoteId: null,
      name: cloudSafeName(input.name, 'Untitled project', 160),
      status: 'active',
      kind: input.kind,
      observedAt,
      source: 'live',
    },
    receipt: {
      receiptId: randomUUID(),
      operation: 'project_update',
      projectId: input.projectId,
      taskId: null,
      messageId: null,
      turnId: null,
      status: 'completed',
      createdAt: observedAt,
      observedAt,
      error: null,
    },
  };
}

function parsePatch(
  input: ProjectUpdateInput,
):
  | { ok: true; patch: CloudWorkspaceSettingsPatch }
  | { ok: false; error: ToolError } {
  const request = parseWorkspaceSettingsPatch({
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.description === undefined
      ? {}
      : { description: input.description }),
  });
  return request.ok
    ? request
    : { ok: false, error: toolError('invalid_argument', request.error) };
}

function settingsMatch(
  settings: { name: string; description: string | null },
  patch: CloudWorkspaceSettingsPatch,
): boolean {
  return (
    (patch.name === undefined || settings.name === patch.name) &&
    (patch.description === undefined ||
      settings.description === patch.description)
  );
}

export async function prepareCloudProjectUpdate(
  input: ProjectUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  try {
    const resolved = await resolveCloudProjectForWrite(context, input);
    if (!resolved.ok) return resolved;
    const row = await (context.db ?? prisma).cloudWorkspace.findFirst({
      where: {
        id: resolved.workspace.id,
        externalId: resolved.workspace.externalId,
        ownerOrganizationId: resolved.workspace.ownerOrganization?.id ?? null,
        archivedAt: null,
        purgedAt: null,
        account: { userId: context.user.id },
      },
      select: { name: true },
    });
    if (row === null) {
      return {
        ok: false,
        error: toolError('not_found', PROJECT_NOT_FOUND),
      };
    }
    return {
      ok: true,
      resolvedTargets: [
        {
          resourceKind: 'cloud_project',
          displayName: safeDisplayName(row.name),
        },
      ],
    };
  } catch (error) {
    return { ok: false, error: writeError(error) };
  }
}

/** Reports a confirmed update as applied only when the saved settings already match it; never writes. */
export async function reconcileCloudProjectUpdate(
  input: ProjectUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  const resolved = await resolveCloudProjectForWrite(context, input);
  if (!resolved.ok) return toolErrorResult(resolved.error);
  const request = parsePatch(input);
  if (!request.ok) return toolErrorResult(request.error);
  const settings = await getWorkspaceSettings(
    context.user.id,
    resolved.workspace.externalId,
  );
  if (!settingsMatch(settings, request.patch)) return null;
  const output = projectUpdateOutput({
    projectId: resolved.workspace.externalId,
    organizationId: resolved.organization.externalId,
    name: settings.name,
    kind: cloudProjectKind(resolved.workspace.executionKind),
    observedAt: new Date(),
  });
  return toolSuccessResult(output, `Updated project ${output.project.name}.`);
}

export async function runCloudProjectUpdate(
  input: ProjectUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<ProjectUpdateResult>> {
  try {
    const resolved = await resolveCloudProjectForWrite(context, input);
    if (!resolved.ok) return resolved;

    const request = parsePatch(input);
    if (!request.ok) return request;

    await updateWorkspaceSettings(
      context.user.id,
      resolved.workspace.externalId,
      request.patch,
    );
    const settings = await getWorkspaceSettings(
      context.user.id,
      resolved.workspace.externalId,
    );
    if (!settingsMatch(settings, request.patch)) {
      return {
        ok: false,
        error: toolError(
          'conflict',
          'The project changed before the update could be verified.',
        ),
      };
    }

    const observedAt = new Date();
    const output = projectUpdateOutput({
      projectId: resolved.workspace.externalId,
      organizationId: resolved.organization.externalId,
      name: settings.name,
      kind: cloudProjectKind(resolved.workspace.executionKind),
      observedAt,
    });
    return {
      ok: true,
      output,
      text: `Updated project ${output.project.name}.`,
    };
  } catch (error) {
    return { ok: false, error: writeError(error) };
  }
}

export { projectUpdateInputSchema, projectUpdateResultSchema };
