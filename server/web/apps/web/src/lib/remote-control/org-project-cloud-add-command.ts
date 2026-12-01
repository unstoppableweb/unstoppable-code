import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type {
  CloudWorkspaceCreateFailure,
  CloudWorkspaceCreateOutcome,
} from '@/components/chat/cloud-workspace-create-payload';
import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';

/**
 * "From my org"'s Add to Cloud for a catalog project (REG-3091).
 *
 * A project it created is listed for the member (`ADDED`, as the desktop Add
 * lists it) and landed on. Nothing created says why and lists nothing,
 * except the server naming the member's existing copy (another tab, a stale
 * list): that copy is opened instead, once this tab's project list has it,
 * refreshing the list first when it does not. Nothing lands once the Add is
 * no longer current.
 */
export interface OrgProjectCloudAddDeps {
  readonly create: (
    project: OrgProjectSummary,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  /** Lists the project for the member; best effort, never awaited. */
  readonly listProject: (projectId: string) => Promise<boolean>;
  /** Whether this tab lists the project, refreshing the list when it does not. */
  readonly ensureListed: (workspaceLocalId: string) => Promise<boolean>;
  /** False once the Add that started this is stale. */
  readonly isCurrent: () => boolean;
  /** Ends the Add on the project; null when the answer named none. */
  readonly land: (workspaceLocalId: string | null) => void;
}

export type OrgProjectCloudAddOutcome =
  | { readonly status: 'landed' }
  | { readonly status: 'failed'; readonly message: string }
  | { readonly status: 'stale' };

const CREATE_FAILED_MESSAGE = 'Unable to create the project.';

export async function addOrgProjectToCloud(
  project: OrgProjectSummary,
  deps: OrgProjectCloudAddDeps,
): Promise<OrgProjectCloudAddOutcome> {
  let outcome: CloudWorkspaceCreateOutcome;
  try {
    outcome = await deps.create(project);
  } catch {
    return deps.isCurrent()
      ? { status: 'failed', message: CREATE_FAILED_MESSAGE }
      : { status: 'stale' };
  }
  if (outcome.kind !== 'failed-before-workspace') {
    // Best effort: the project exists either way, and its row says so.
    if (outcome.workspaceId !== null && project.listed === false)
      void deps.listProject(project.id);
    if (!deps.isCurrent()) return { status: 'stale' };
    deps.land(
      outcome.workspaceId === null
        ? null
        : cloudWorkspaceLocalId(outcome.workspaceId),
    );
    return { status: 'landed' };
  }
  return openExistingCopy(outcome.failure, deps);
}

/** A refusal that names the member's existing copy lands there instead. */
async function openExistingCopy(
  failure: CloudWorkspaceCreateFailure,
  deps: OrgProjectCloudAddDeps,
): Promise<OrgProjectCloudAddOutcome> {
  if (!deps.isCurrent()) return { status: 'stale' };
  const copy =
    failure.code === 'cloud-repository-org-copy-exists'
      ? failure.details?.workspaceId
      : undefined;
  if (copy === undefined) return { status: 'failed', message: failure.message };
  const localId = cloudWorkspaceLocalId(copy);
  const listed = await deps.ensureListed(localId).catch((): boolean => false);
  if (!deps.isCurrent()) return { status: 'stale' };
  // Still not listed (not visible to this member): say so rather than close
  // on nothing.
  if (!listed) return { status: 'failed', message: failure.message };
  deps.land(localId);
  return { status: 'landed' };
}
