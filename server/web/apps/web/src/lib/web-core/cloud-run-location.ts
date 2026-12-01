// ---------------------------------------------------------------------------
// Where a cloud run executes (CAN-6672, plan CP-29).
//
// A start names its place in its scope: nothing for a global run, a cloud
// project (`scope.workspaceId`) for a run in the project's folder, and also
// one of its worktrees (`scope.worktreeId`) for a run in that worktree. The
// run service resolves it once, as the caller may reach it now, and pins it
// with the run, so every incarnation and replay runs in the same place:
//
// - `global`: an ephemeral run sandbox with a scratch workspace.
// - `directory` in a repository project: an ephemeral run sandbox cut from
//   the project's template, every template project pinned at the commit a
//   new worktree with no chosen base would start from. A project whose
//   repositories span GitHub App installations is refused: a run's GitHub
//   credentials (REG-3149) reach one installation.
// - `directory` in a Cowork project: the project's own sandbox, where its
//   files are.
// - `worktree`: the worktree's own sandbox, beside its chats.
//
// A project must belong to the run owner (a person's project for a
// Personal run, the organization's for its run) and the caller must still be
// that organization's member. Multi-repository projects (REG-3023) are
// served like any other.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { isUuid } from '@/lib/uuid';
import { refuse, type WebCoreError } from '@/lib/web-core/operations';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/);
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The most template projects a run checks out: Core's credential limit. */
export const CLOUD_RUN_CHECKOUTS_MAX = 16;

export const CloudRunCheckoutSchema = z.strictObject({
  templateProjectId: uuid,
  /** `owner/name` on GitHub. */
  repository: z.string().min(3).max(201),
  installationId: z.string().min(1).max(32),
  /** Its folder under the sandbox root. */
  mountPath: z.string().min(1).max(255),
  baseRef: z.string().min(1).max(255),
  baseSha: z.string().regex(COMMIT_SHA),
});
export type CloudRunCheckout = z.output<typeof CloudRunCheckoutSchema>;

/**
 * The pushed head a worktree run executes at (CAN-6869): a local worktree's
 * run in the cloud pins its branch and commit, and the supervisor moves the
 * worktree's checkout there before the runner starts.
 */
export const CloudRunPinnedHeadSchema = z.strictObject({
  branch: z.string().min(1).max(255),
  headSha: z.string().regex(COMMIT_SHA),
});
export type CloudRunPinnedHead = z.output<typeof CloudRunPinnedHeadSchema>;

/** Where a non-global run executes, pinned with the run. */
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
    /** A local worktree's run (CAN-6869): the pushed head it runs at. */
    head: CloudRunPinnedHeadSchema.optional(),
  }),
]);
export type CloudRunLocation = z.output<typeof CloudRunLocationSchema>;

/** The run scope a location runs as. */
export function cloudRunScopeOf(
  location: CloudRunLocation | undefined,
): PipelineExecutionScope {
  if (location === undefined) return 'global';
  return location.kind === 'worktree' ? 'worktree' : 'directory';
}

/** What a start names: a project, and maybe one of its worktrees. */
export interface CloudRunPlace {
  readonly projectId: string;
  readonly worktreeId?: string;
}

/** The caller and the run's owner, as the resolver checks them. */
export interface CloudRunLocationCaller {
  /** The caller's user row id. */
  readonly userId: number;
  /** `personal` or `org:<uuid>`. */
  readonly owner: string;
}

/** Resolves a place for a caller, or throws the web core refusal. */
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

/** The project and worktree facts the resolver reads. */
export interface CloudRunLocationSource {
  readonly project: (
    userId: number,
    projectId: string,
  ) => Promise<{
    readonly externalId: string;
    /** The owning organization's external id; null for a person's. */
    readonly ownerOrganizationId: string | null;
    /** Whether the caller may still work in it (organization membership). */
    readonly ownerAllowed: boolean;
    readonly archived: boolean;
    readonly executionKind: 'COWORK' | 'REPOSITORY';
    /** A repository project's template once it is ready; null otherwise. */
    readonly templateId: string | null;
  } | null>;
  readonly worktree: (
    userId: number,
    worktreeId: string,
  ) => Promise<{
    readonly externalId: string;
    readonly projectId: string;
    /** READY, not archived, not combining and not awaiting recovery. */
    readonly ready: boolean;
  } | null>;
  readonly checkouts: (
    userId: number,
    projectId: string,
  ) => Promise<readonly CloudRunCheckout[]>;
}

/** The resolver over its source, with the refusals every host shares. */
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
    // A run works in one folder that holds every checkout: a combined
    // project's repositories sit side by side with no root repository, so
    // its folder runs have nowhere to start (its worktrees do).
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
