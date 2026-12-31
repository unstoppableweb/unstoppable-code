import {
  buildOrgProjectDeepLink,
  type OrgProjectSummary,
  type OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';

export interface OrgProjectAddCommandDeps {
  readonly setupOnPairedDesktop?: (
    projectId: string,
  ) => Promise<OrgProjectSetupProgress>;

  readonly desktopScheme: string;
  readonly listProject: (projectId: string) => Promise<boolean>;
  readonly openDesktopLink: (url: string) => void;
}

export type OrgProjectAddOutcome =
  | { readonly status: 'opened'; readonly url: string }
  | { readonly status: 'listing-failed' }
  | { readonly status: 'setup-unavailable' }
  | {
      readonly status: 'setup-started';
      readonly progress: OrgProjectSetupProgress;
    };

export async function addOrgProjectFromRemoteControl(
  project: Pick<OrgProjectSummary, 'id' | 'listed' | 'topology'>,
  organizationId: string,
  deps: OrgProjectAddCommandDeps,
): Promise<OrgProjectAddOutcome> {
  if (project.topology === 'multi-repo') {
    if (!deps.setupOnPairedDesktop) return { status: 'setup-unavailable' };
    return {
      status: 'setup-started',
      progress: await deps.setupOnPairedDesktop(project.id),
    };
  }
  if (project.listed === false) {
    const listed = await deps.listProject(project.id);
    if (listed === false) return { status: 'listing-failed' };
  }
  const url = buildOrgProjectDeepLink(
    deps.desktopScheme,
    project.id,
    organizationId,
  );
  deps.openDesktopLink(url);
  return { status: 'opened', url };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function orgProjectIdsSetUpOnDesktop(
  snapshot: { readonly workspaces: readonly object[] } | null,
  organizationId: string | null,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (snapshot === null || organizationId === null) return ids;
  for (const row of snapshot.workspaces) {
    if ('placeholder' in row && row.placeholder !== undefined) continue;
    const owner = 'owner' in row ? row.owner : undefined;
    if (
      isRecord(owner) &&
      owner.type === 'organization' &&
      owner.organizationId === organizationId &&
      typeof owner.projectId === 'string'
    )
      ids.add(owner.projectId);
  }
  return ids;
}
