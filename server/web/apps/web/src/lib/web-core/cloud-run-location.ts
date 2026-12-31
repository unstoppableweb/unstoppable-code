import 'server-only';
import { z } from 'zod';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { isUuid } from '@/lib/uuid';
import { refuse, type WebCoreError } from '@/lib/web-core/operations';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/);
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export const CLOUD_RUN_CHECKOUTS_MAX = 16;

export const CloudRunCheckoutSchema = z.strictObject({
  templateProjectId: uuid,
  repository: z.string().min(3).max(201),
  installationId: z.string().min(1).max(32),
  mountPath: z.string().min(1).max(255),
  baseRef: z.string().min(1).max(255),
  baseSha: z.string().regex(COMMIT_SHA),
});
export type CloudRunCheckout = z.output<typeof CloudRunCheckoutSchema>;

export const CloudRunPinnedHeadSchema = z.strictObject({
  branch: z.string().min(1).max(255),
  headSha: z.string().regex(COMMIT_SHA),
});
export type CloudRunPinnedHead = z.output<typeof CloudRunPinnedHeadSchema>;

export const CloudRunLocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project'),
    projectId: uuid,
    templateId: uuid,
    checkouts: z
      .array(CloudRunCheckoutSchema)
      .min(1)
      .max(CLOUD_RUN_CHECKOUTS_MAX),
  }),
  z.strictObject({ kind: z.literal('cowork'), projectId: uuid }),
  z.strictObject({
    kind: z.literal('worktree'),
    projectId: uuid,
    worktreeId: uuid,
    head: CloudRunPinnedHeadSchema.optional(),
  }),
]);
export type CloudRunLocation = z.output<typeof CloudRunLocationSchema>;

export function cloudRunScopeOf(
  location: CloudRunLocation | undefined,
): PipelineExecutionScope {
  if (location === undefined) return 'global';
  return location.kind === 'worktree' ? 'worktree' : 'directory';
}

export interface CloudRunPlace {
  readonly projectId: string;
  readonly worktreeId?: string;
}

export interface CloudRunLocationCaller {
  readonly userId: number;
  readonly owner: string;
}

export type CloudRunLocationResolver = (
  caller: CloudRunLocationCaller,
  place: CloudRunPlace,
) => Promise<CloudRunLocation>;

const NOT_FOUND = (): WebCoreError =>
  refuse('not_found', 'This project or worktree was not found.');

const UNREADY = (message: string, reason: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'core.pipeline.cloudRunRefused',
    details: { reason },
  });

export interface CloudRunLocationSource {
  readonly project: (
    userId: number,
    projectId: string,
  ) => Promise<{
    readonly externalId: string;
    readonly ownerOrganizationId: string | null;
    readonly ownerAllowed: boolean;
    readonly archived: boolean;
    readonly executionKind: 'COWORK' | 'REPOSITORY';
    readonly templateId: string | null;
  } | null>;
  readonly worktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<{
    readonly externalId: string;
    readonly projectId: string;
    readonly ready: boolean;
  } | null>;
  readonly checkouts: (
    userId: number,
    projectId: string,
  ) => Promise<readonly CloudRunCheckout[]>;
}

export function cloudRunLocationResolver(
  source: CloudRunLocationSource,
): CloudRunLocationResolver {
  return async (caller, place) => {
    if (
      !isUuid(place.projectId) ||
      (place.worktreeId !== undefined && !isUuid(place.worktreeId))
    )
      throw NOT_FOUND();
    const project = await source.project(caller.userId, place.projectId);
    if (project === null || !project.ownerAllowed) throw NOT_FOUND();
    const projectOwner =
      project.ownerOrganizationId === null
        ? 'personal'
        : `org:${project.ownerOrganizationId}`;
    if (projectOwner !== caller.owner.toLowerCase())
      throw refuse(
        'invalid_argument',
        "This project belongs to another owner. Run the workflow as the project's owner.",
      );
    if (project.archived)
      throw UNREADY('This project is archived.', 'project_archived');
    if (place.worktreeId !== undefined) {
      if (project.executionKind !== 'REPOSITORY') throw NOT_FOUND();
      const worktree = await source.worktree(caller.userId, place.worktreeId);
      if (worktree === null || worktree.projectId !== project.externalId)
        throw NOT_FOUND();
      if (!worktree.ready)
        throw UNREADY(
          "This worktree isn't ready to run workflows. Try again once it is.",
          'worktree_unavailable',
        );
      return {
        kind: 'worktree',
        projectId: project.externalId,
        worktreeId: worktree.externalId,
      };
    }
    if (project.executionKind === 'COWORK')
      return { kind: 'cowork', projectId: project.externalId };
    if (project.templateId === null)
      throw UNREADY(
        "This project's setup hasn't finished yet.",
        'template_not_ready',
      );
    const checkouts = await source.checkouts(caller.userId, project.externalId);
    if (checkouts.length === 0 || checkouts.length > CLOUD_RUN_CHECKOUTS_MAX)
      throw UNREADY(
        "This project's setup hasn't finished yet.",
        'template_not_ready',
      );
    if (
      checkouts.some(
        (checkout) => checkout.installationId !== checkouts[0]?.installationId,
      )
    )
      throw UNREADY(
        "This project's repositories come from more than one GitHub App installation, which one cloud run can't reach together.",
        'installations_span',
      );
    if (
      checkouts.length > 1 &&
      !checkouts.some((checkout) => checkout.mountPath === 'workspace')
    )
      throw UNREADY(
        "This project's repositories have no root folder a run can work in. Run the workflow in one of its worktrees.",
        'no_root_checkout',
      );
    return {
      kind: 'project',
      projectId: project.externalId,
      templateId: project.templateId,
      checkouts: [...checkouts],
    };
  };
}
