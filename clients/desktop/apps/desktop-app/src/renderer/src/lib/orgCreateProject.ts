import type {
  AppAdvisorUiStateSnapshot,
  OrgMemberFolderInspection,
  OrgMemberFolderRefusalReason,
} from '@canopy/desktop-shared/types';
import { orgOutsideRepositoriesText } from '@canopy/desktop-shared/lib/org-multi-repo-copy';

export type OrgCreateFolderCheck =
  | { readonly status: 'checking' }
  | {
      readonly status: 'checked';
      readonly inspection: OrgMemberFolderInspection;
    };

export type OrgCreateProjectKind = 'code' | 'cowork' | 'multi-repo';

type AddWorkspaceSnapshot = NonNullable<
  AppAdvisorUiStateSnapshot['addWorkspace']
>;

interface OrgFolderDraft {
  readonly codeEligible: boolean;
  readonly folderPath: string | null;
  readonly folderCheck: OrgCreateFolderCheck | null;
}

export function resolveOrgFolderProjectKind({
  codeEligible,
  folderCheck,
}: Omit<OrgFolderDraft, 'folderPath'>): OrgCreateProjectKind | null {
  if (!codeEligible) return 'cowork';
  if (folderCheck?.status !== 'checked') return null;
  return folderCheck.inspection.kind === 'refused'
    ? null
    : folderCheck.inspection.kind;
}

export function orgFolderNeedsConfirmation(
  inspection: OrgMemberFolderInspection,
): boolean {
  if (inspection.kind === 'multi-repo')
    return inspection.personalWorkspaceId !== undefined;
  return (
    inspection.kind === 'code' &&
    (inspection.personalWorkspaceId !== undefined ||
      inspection.target !== 'new')
  );
}

export function resolveOrgCreateFolderKind({
  codeEligible,
  folderPath,
  folderCheck,
}: OrgFolderDraft): NonNullable<AddWorkspaceSnapshot['folderKind']> {
  if (folderPath === null) return 'none';
  if (!codeEligible) return 'folder';
  if (folderCheck?.status !== 'checked') return 'checking';
  switch (folderCheck.inspection.kind) {
    case 'cowork':
      return 'folder';
    case 'code':
    case 'multi-repo':
      return 'git-repository';
    case 'refused':
      return 'refused';
  }
}

export function orgCreateFolderRefusalText(
  reason: OrgMemberFolderRefusalReason,
  organizationName: string,
  repositories?: readonly string[],
): string {
  switch (reason) {
    case 'outside-organization':
      return orgOutsideRepositoriesText(repositories ?? [], organizationName);
    case 'inside-repo':
      return "This folder is inside a git repository. Choose the repository's top folder.";
    case 'linked-worktree':
      return "This folder is a git worktree. Choose the repository's main folder.";
    case 'multi-repo':
      return 'This folder is a multi-repo project. Choose a folder with one repository.';
    case 'already-org-project':
      return 'This folder is already an organization project. Choose another folder.';
    case 'overlaps-project':
      return 'This folder overlaps a project you already have. Choose another folder.';
    case 'app-data-folder':
      return "This folder overlaps the app's data folder. Choose another folder.";
    case 'no-access':
    case 'ambiguous':
      return `${organizationName} already has a project for this repository. Ask an admin for access.`;
    case 'unreadable':
      return "Couldn't check this folder. Choose it again.";
  }
}

export function orgCloneRefusalRemedy(
  reason: OrgMemberFolderRefusalReason,
): 'choose-folder' | 'check-again' | null {
  switch (reason) {
    case 'inside-repo':
    case 'linked-worktree':
    case 'already-org-project':
    case 'overlaps-project':
    case 'app-data-folder':
      return 'choose-folder';
    case 'unreadable':
      return 'check-again';
    case 'multi-repo':
    case 'no-access':
    case 'ambiguous':
    case 'outside-organization':
      return null;
  }
}
