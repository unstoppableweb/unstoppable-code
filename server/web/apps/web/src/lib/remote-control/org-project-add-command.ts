import {
  buildOrgProjectDeepLink,
  type OrgProjectSummary,
  type OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';

/**
 * The portal's Add for an organization catalog project (CAN-3537).
 *
 * Setting a project up clones it on a desktop, so the portal cannot do it
 * itself. Add lists the project for the member when it is not listed yet (the
 * existing preference write; setup admits only listed projects) and then opens
 * it on the desktop through the `org-project` deep link, which hands it to the
 * desktop's setup dialog, as desktop's own Add does with no remembered folder.
 * A failed listing opens nothing.
 */
export interface OrgProjectAddCommandDeps {
  /** Complete shared definitions materialize on the explicitly paired host. */
  readonly setupOnPairedDesktop?: (
    projectId: string,
  ) => Promise<OrgProjectSetupProgress>;

  /** The brand's desktop URL scheme. */
  readonly desktopScheme: string;
  /** Lists the project for the member; resolves `false` when it failed. */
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

/**
 * The organization projects the paired desktop has set up: the snapshot rows
 * bound to them. A placeholder is a catalog project it has not set up.
 */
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
