import {
  refuseWorktreeCreation,
  WorktreeCreationRefusedError,
  type WorktreeCreationRefusal,
} from './create-orchestration';

export type WorktreeCreationWorkspaceKind = 'single-repo' | 'multi-repo';

export interface WorktreeSelectionFields {
  branchName?: string;
  existingBranch?: string;
  existingBranchRepoPaths?: readonly string[];
  suggestedBranch?: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  baseBranchesByRepo?: Record<string, string>;
}

export type WorktreeBranchSelection =
  | { kind: 'default' }
  | { kind: 'new'; branchName: string }
  | {
      kind: 'existing';
      branchName: string;
      restoreRepoPaths?: readonly string[];
    }
  | { kind: 'suggested'; branchName: string };

export type WorktreeBaseSelection =
  | { kind: 'repository-default' }
  | { kind: 'branch'; baseBranch: string }
  | { kind: 'worktree'; baseWorktreeId: string }
  | { kind: 'per-repository'; baseBranches: Readonly<Record<string, string>> };

export interface WorktreeCreationSelection {
  branch: WorktreeBranchSelection;
  base: WorktreeBaseSelection;
}

export {
  refuseWorktreeCreation,
  WorktreeCreationRefusedError,
  type WorktreeCreationRefusal,
};

function requestedBranchName(branchName: string | undefined): string | null {
  if (branchName === undefined) {
    return null;
  }
  if (!branchName || branchName.startsWith('-')) {
    refuseWorktreeCreation(
      'invalid-selection',
      'Branch name must be a non-empty value',
    );
  }
  return branchName;
}

function resolveBranchSelection(
  fields: WorktreeSelectionFields,
): WorktreeBranchSelection {
  const explicitBranch = requestedBranchName(fields.branchName?.trim());
  const existingBranch = requestedBranchName(fields.existingBranch);
  const suggestedBranch = requestedBranchName(fields.suggestedBranch);
  const intents = [explicitBranch, existingBranch, suggestedBranch].filter(
    (branch) => branch !== null,
  );
  if (intents.length > 1) {
    refuseWorktreeCreation(
      'invalid-selection',
      'existingBranch, branchName, and suggestedBranch cannot be combined',
    );
  }
  if (fields.existingBranchRepoPaths && existingBranch === null) {
    refuseWorktreeCreation(
      'invalid-selection',
      'existingBranchRepoPaths requires existingBranch',
    );
  }
  if (existingBranch !== null) {
    return {
      kind: 'existing',
      branchName: existingBranch,
      ...(fields.existingBranchRepoPaths
        ? { restoreRepoPaths: [...fields.existingBranchRepoPaths] }
        : {}),
    };
  }
  if (suggestedBranch !== null) {
    return { kind: 'suggested', branchName: suggestedBranch };
  }
  if (explicitBranch !== null) {
    return { kind: 'new', branchName: explicitBranch };
  }
  return { kind: 'default' };
}

function resolveBaseSelection(
  fields: WorktreeSelectionFields,
  workspaceKind: WorktreeCreationWorkspaceKind,
  branch: WorktreeBranchSelection,
): WorktreeBaseSelection {
  if (workspaceKind === 'single-repo' && fields.baseBranchesByRepo) {
    refuseWorktreeCreation(
      'invalid-selection',
      'baseBranchesByRepo is only supported for multi-repository projects',
    );
  }
  const baseBranches =
    fields.baseBranchesByRepo &&
    Object.keys(fields.baseBranchesByRepo).length > 0
      ? fields.baseBranchesByRepo
      : null;
  if (baseBranches && (fields.baseBranch || fields.baseWorktreeId)) {
    refuseWorktreeCreation(
      'invalid-selection',
      'baseBranchesByRepo cannot be combined with baseBranch or baseWorktreeId',
    );
  }
  if (
    fields.baseWorktreeId &&
    (fields.baseBranch || branch.kind === 'existing')
  ) {
    refuseWorktreeCreation(
      'invalid-selection',
      'baseWorktreeId is mutually exclusive with baseBranch and existingBranch',
    );
  }
  if (baseBranches) {
    return { kind: 'per-repository', baseBranches: { ...baseBranches } };
  }
  if (fields.baseBranch) {
    return { kind: 'branch', baseBranch: fields.baseBranch };
  }
  if (fields.baseWorktreeId) {
    return { kind: 'worktree', baseWorktreeId: fields.baseWorktreeId };
  }
  return { kind: 'repository-default' };
}

export function resolveWorktreeCreationSelection(
  fields: WorktreeSelectionFields,
  workspaceKind: WorktreeCreationWorkspaceKind,
): WorktreeCreationSelection {
  const branch = resolveBranchSelection(fields);
  return { branch, base: resolveBaseSelection(fields, workspaceKind, branch) };
}

export function projectWorktreeCreationSelection(
  selection: WorktreeCreationSelection,
): WorktreeSelectionFields {
  const fields: WorktreeSelectionFields = {};
  const { branch, base } = selection;
  if (branch.kind === 'new') fields.branchName = branch.branchName;
  if (branch.kind === 'suggested') fields.suggestedBranch = branch.branchName;
  if (branch.kind === 'existing') {
    fields.existingBranch = branch.branchName;
    if (branch.restoreRepoPaths) {
      fields.existingBranchRepoPaths = [...branch.restoreRepoPaths];
    }
  }
  if (base.kind === 'branch') fields.baseBranch = base.baseBranch;
  if (base.kind === 'worktree') fields.baseWorktreeId = base.baseWorktreeId;
  if (base.kind === 'per-repository') {
    fields.baseBranchesByRepo = { ...base.baseBranches };
  }
  return fields;
}

export function requestedBranchNames(branch: WorktreeBranchSelection): {
  explicitBranch: string | null;
  existingBranch: string | null;
  suggestedBranch: string | null;
} {
  return {
    explicitBranch: branch.kind === 'new' ? branch.branchName : null,
    existingBranch: branch.kind === 'existing' ? branch.branchName : null,
    suggestedBranch: branch.kind === 'suggested' ? branch.branchName : null,
  };
}
