import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type {
  CloudWorkspaceCreateFailure,
  CloudWorkspaceCreateOutcome,
} from '@/components/chat/cloud-workspace-create-payload';
import { cloudWorkspaceLocalId } from '@/lib/cloud-client/cloud-snapshot';

export interface OrgProjectCloudAddDeps {
  readonly create: (
    project: OrgProjectSummary,
  ) => Promise<CloudWorkspaceCreateOutcome>;
  readonly listProject: (projectId: string) => Promise<boolean>;
  readonly ensureListed: (workspaceLocalId: string) => Promise<boolean>;
  readonly isCurrent: () => boolean;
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
  if (!listed) return { status: 'failed', message: failure.message };
  deps.land(localId);
  return { status: 'landed' };
}
