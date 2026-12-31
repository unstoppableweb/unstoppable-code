import {
  collapseBranchDuplicates,
  type BranchListEntry,
} from '@canopy/ui-shared/lib/branch-options';
import type { BaseBranchPickerBranchState } from './BaseBranchPicker';

export interface BaseBranchCatalogue {
  readonly supported: boolean;
  readonly branches: readonly BranchListEntry[];
  readonly defaultBranch: string | null;
  readonly truncated?: boolean;
}

export interface DefaultBaseBranchTarget {
  readonly branchName: string;
  readonly isRemote: boolean;
  readonly observed: boolean;
}

export const BASE_BRANCH_CATALOGUE_ERROR = "Couldn't load branches.";

export function defaultBaseBranchTarget(
  catalogue: BaseBranchCatalogue,
): DefaultBaseBranchTarget | null {
  const defaultBranch = catalogue.defaultBranch;
  const branchName =
    defaultBranch ||
    catalogue.branches.find((branch) => branch.isCurrent && branch.hasLocalRef)
      ?.name;
  if (!branchName) return null;
  const matchingBranch =
    catalogue.branches.find(
      (branch) => branch.name === branchName && branch.hasRemoteRef,
    ) ?? catalogue.branches.find((branch) => branch.name === branchName);
  const isRemote = Boolean(defaultBranch && matchingBranch?.hasRemoteRef);
  const observed = Boolean(
    isRemote ? matchingBranch?.hasRemoteRef : matchingBranch?.hasLocalRef,
  );
  return { branchName, isRemote, observed };
}

export function baseBranchCatalogueState({
  status,
  catalogue,
  exact,
}: {
  status: 'idle' | 'loading' | 'ready' | 'error';
  catalogue: BaseBranchCatalogue | null;
  exact: boolean;
}): BaseBranchPickerBranchState {
  if (status === 'loading') return { kind: 'loading' };
  if (status === 'error')
    return { kind: 'error', message: BASE_BRANCH_CATALOGUE_ERROR };
  const discovered =
    catalogue?.supported === true
      ? collapseBranchDuplicates(catalogue.branches)
      : [];
  const branches = exact
    ? discovered
    : discovered
        .filter((branch) => branch.hasLocalRef)
        .map((branch) => ({ ...branch, hasRemoteRef: false }));
  return catalogue?.truncated === true
    ? { kind: 'ready', branches, truncated: true }
    : { kind: 'ready', branches };
}
