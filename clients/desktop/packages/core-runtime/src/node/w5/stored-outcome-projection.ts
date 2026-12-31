import type {
  CoreWorkspace,
  CoreWorktree,
} from '@canopy/protocol/canopy-core/core';
import { projectCoreWorktree } from '../workspace/core-workspace-projection';
import {
  at,
  finiteNumber,
  flag,
  list,
  object,
  oneOf,
  optional,
  text,
  textList,
  textRecord,
  W5OutcomeDecodeError,
} from './outcome-decoding';
import {
  decodeW5WorktreeBranchRenameOutcome,
  decodeW5WorktreeUpdateOutcome,
  type W5WorktreeOutcome,
} from './worktree-outcome';

export { W5OutcomeDecodeError } from './outcome-decoding';

export const W5_STORED_OUTCOME_VERSION = 1;

export function w5StoredOutcomeForm(outcome: unknown): unknown {
  return JSON.parse(JSON.stringify(outcome ?? null));
}

export function w5StoredOutcomeVersion(stored: unknown): number {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored))
    return 1;
  if (!Object.prototype.hasOwnProperty.call(stored, 'version')) return 1;
  const version: unknown = Reflect.get(stored, 'version');
  if (version !== W5_STORED_OUTCOME_VERSION)
    throw new W5OutcomeDecodeError('version');
  return version;
}

export interface W5WorktreeOutcomeContext {
  workspaceId: string;
}

const WORKSPACE_TYPES = ['single-repo', 'multi-repo', 'cowork'] as const;
const SETUP_PHASES = ['git-pending', 'git-ready'] as const;
const REPAIR_CODES = [
  'missing-gitignore',
  'invalid-gitignore',
  'missing-canopy-json',
  'invalid-canopy-json',
  'missing-claude-md',
  'invalid-agents-md',
] as const;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

export interface W5WorkspaceCreationResult {
  workspace: CoreWorkspace;
  clonedRepoIds: string[];
  scriptActionsOperationId?: string;
}

export interface W5WorktreeRepairIssue {
  code: (typeof REPAIR_CODES)[number];
  blocking: boolean;
}

export type W5WorktreeCreationResult =
  | { status: 'created'; worktree: CoreWorktree }
  | {
      status: 'needs-repair';
      worktreeId: string;
      branchName: string;
      repairIssues: W5WorktreeRepairIssue[];
    }
  | { status: 'create-abandoned'; branchName?: string };

export interface W5WorktreeUpdateResult {
  worktree: CoreWorktree;
  changed: boolean;
}

export interface W5WorktreeBranchRenameResult {
  branchName: string;
  worktree: CoreWorktree | null;
}

export interface W5ReorderAcknowledgement {
  acknowledged: true;
}

function projectRow(
  context: W5WorktreeOutcomeContext,
  row: Pick<
    W5WorktreeOutcome,
    | 'id'
    | 'displayName'
    | 'branchName'
    | 'createdAt'
    | 'label'
    | 'trackedBaseBranch'
    | 'setupPhase'
  >,
): CoreWorktree {
  const { id, ...fields } = row;
  return projectCoreWorktree(context.workspaceId, { ...fields, uuid: id });
}

function projectWorkspaceCreationV1(
  stored: unknown,
): W5WorkspaceCreationResult {
  const input = object(stored, '');
  const row = object(input.workspace, 'workspace');
  const type = oneOf(row.type, WORKSPACE_TYPES, 'workspace.type');
  const workspace: CoreWorkspace = {
    workspaceId: text(row.id, 'workspace.id'),
    name: text(row.name, 'workspace.name'),
    kind: type === 'cowork' ? 'cowork' : 'git',
    repositorySources: [],
    settings: {},
  };
  const color = text(row.color, 'workspace.color');
  finiteNumber(row.order, 'workspace.order');
  const collapsed = optional(row.collapsed, 'workspace.collapsed', flag);
  if (HEX_COLOR.test(color)) workspace.color = color;
  if (collapsed !== undefined) workspace.collapsed = collapsed;
  const clonedRepoIds = textList(input.clonedRepoIds, 'clonedRepoIds');
  const scriptActionsOperationId = optional(
    input.scriptActionsOperationId,
    'scriptActionsOperationId',
    text,
  );
  return scriptActionsOperationId === undefined
    ? { workspace, clonedRepoIds }
    : { workspace, clonedRepoIds, scriptActionsOperationId };
}

function decodeRepairIssues(
  value: unknown,
  path: string,
): W5WorktreeRepairIssue[] {
  return list(value, path, (item, itemPath) => {
    const issue = object(item, itemPath);
    const code = oneOf(issue.code, REPAIR_CODES, at(itemPath, 'code'));
    text(issue.message, at(itemPath, 'message'));
    return { code, blocking: flag(issue.blocking, at(itemPath, 'blocking')) };
  });
}

const CREATE_ABANDONED_FIELDS: ReadonlySet<string> = new Set([
  'status',
  'version',
  'workspaceKind',
  'branchName',
]);

function projectWorktreeCreationV1(
  stored: unknown,
  context: W5WorktreeOutcomeContext,
): W5WorktreeCreationResult {
  const input = object(stored, '');
  if (input.status === 'create-abandoned') {
    for (const key of Object.keys(input))
      if (!CREATE_ABANDONED_FIELDS.has(key))
        throw new W5OutcomeDecodeError(key);
    if (input.workspaceKind !== undefined)
      oneOf(
        input.workspaceKind,
        ['single-repo', 'multi-repo'],
        'workspaceKind',
      );
    return input.branchName === undefined
      ? { status: 'create-abandoned' }
      : {
          status: 'create-abandoned',
          branchName: text(input.branchName, 'branchName'),
        };
  }
  if (input.status === 'needs-repair') {
    oneOf(input.workspaceKind, ['multi-repo'], 'workspaceKind');
    const worktreeId = text(input.worktreeId, 'worktreeId');
    const branchName = text(input.branchName, 'branchName');
    const repairIssues = decodeRepairIssues(input.repairIssues, 'repairIssues');
    const response = object(input.response, 'response');
    text(response.id, 'response.id');
    text(response.branchName, 'response.branchName');
    optional(response.existingBranch, 'response.existingBranch', text);
    optional(
      response.trackedRepoBaseBranches,
      'response.trackedRepoBaseBranches',
      textRecord,
    );
    if (response.needsRepair !== true)
      throw new W5OutcomeDecodeError('response.needsRepair');
    decodeRepairIssues(response.repairIssues, 'response.repairIssues');
    return { status: 'needs-repair', worktreeId, branchName, repairIssues };
  }
  oneOf(input.status, ['created'], 'status');
  oneOf(input.workspaceKind, ['single-repo', 'multi-repo'], 'workspaceKind');
  const record = object(input.record, 'record');
  const row = {
    id: text(record.worktreeId, 'record.worktreeId'),
    branchName: text(record.branchName, 'record.branchName'),
    createdAt: text(record.createdAt, 'record.createdAt'),
    setupPhase: oneOf(record.setupPhase, SETUP_PHASES, 'record.setupPhase'),
    trackedBaseBranch:
      record.trackedBaseBranch === null
        ? null
        : text(record.trackedBaseBranch, 'record.trackedBaseBranch'),
  };
  textRecord(record.trackedRepoBaseBranches, 'record.trackedRepoBaseBranches');
  if (record.includedRepoIds !== null)
    textList(record.includedRepoIds, 'record.includedRepoIds');
  const response = object(input.response, 'response');
  text(response.id, 'response.id');
  text(response.branchName, 'response.branchName');
  text(response.createdAt, 'response.createdAt');
  optional(response.setupPhase, 'response.setupPhase', (value, path) =>
    oneOf(value, SETUP_PHASES, path),
  );
  optional(response.trackedBaseBranch, 'response.trackedBaseBranch', (v, p) =>
    v === null ? null : text(v, p),
  );
  optional(
    response.trackedRepoBaseBranches,
    'response.trackedRepoBaseBranches',
    textRecord,
  );
  return { status: 'created', worktree: projectRow(context, row) };
}

export function projectW5WorkspaceCreationOutcome(
  stored: unknown,
): W5WorkspaceCreationResult {
  w5StoredOutcomeVersion(stored);
  return projectWorkspaceCreationV1(stored);
}

export function projectW5WorktreeCreationOutcome(
  stored: unknown,
  context: W5WorktreeOutcomeContext,
): W5WorktreeCreationResult {
  w5StoredOutcomeVersion(stored);
  return projectWorktreeCreationV1(stored, context);
}

export function projectW5WorktreeUpdateOutcome(
  stored: unknown,
  context: W5WorktreeOutcomeContext,
): W5WorktreeUpdateResult {
  w5StoredOutcomeVersion(stored);
  const outcome = decodeW5WorktreeUpdateOutcome(stored);
  return {
    worktree: projectRow(context, outcome.worktree),
    changed: outcome.changed,
  };
}

export function projectW5WorktreeBranchRenameOutcome(
  stored: unknown,
  context: W5WorktreeOutcomeContext,
): W5WorktreeBranchRenameResult {
  w5StoredOutcomeVersion(stored);
  const outcome = decodeW5WorktreeBranchRenameOutcome(stored);
  return {
    branchName: outcome.branchName,
    worktree: outcome.worktree && projectRow(context, outcome.worktree),
  };
}

export type W5ReorderOperation =
  | 'core.workspace.reorder'
  | 'core.worktree.reorder';

export function projectW5ReorderOutcome(
  operation: W5ReorderOperation,
  stored: unknown,
): W5ReorderAcknowledgement {
  if (operation === 'core.worktree.reorder') {
    if (stored !== null && stored !== undefined)
      throw new W5OutcomeDecodeError('');
  } else {
    w5StoredOutcomeVersion(stored);
    textList(object(stored, '').workspaceIds, 'workspaceIds');
  }
  return { acknowledged: true };
}
