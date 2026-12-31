import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ScheduleOwnership } from '@canopy/core-runtime/node/automation/module';
import {
  assertNoUnreadableProvenance,
  type readReceipts,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isInstallReceipt } from '@canopy/protocol/install-receipt';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  resolveShareRunWorkOwnerFromDataRoot,
  type PersonalOrgLinkResolver,
} from './telemetry-sync/data-root-readers';

export interface ScheduleOwnershipScope {
  readonly accountId: string;
  readonly context: WorkspaceContext;
}

interface OwnedScheduleFields {
  readonly id: string;
  readonly action?: unknown;
  readonly executionContext?: unknown;
  readonly publicInstallContext?: unknown;
  readonly createdByAccountId?: unknown;
  readonly cloudSchedule?: unknown;
  readonly artifactRepublish?: unknown;
}

type Destination =
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly worktreeId: string;
    };

type Receipts = Awaited<ReturnType<typeof readReceipts>>;

export const NO_RECEIPTS: Receipts = {
  version: 1,
  byAccount: {},
  unreadableAccounts: [],
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

async function readJson(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  return value;
}

function namedAccounts(activity: OwnedScheduleFields): string[] {
  return [
    activity.createdByAccountId,
    ...[activity.cloudSchedule, activity.artifactRepublish].map((binding) =>
      isRecord(binding) ? binding.accountId : undefined,
    ),
  ].flatMap((value) => {
    const accountId = text(value);
    return accountId === undefined ? [] : [accountId];
  });
}

export function destinationOf(action: unknown): Destination {
  if (!isRecord(action)) return { kind: 'unknown' };
  const project = (projectId: unknown, worktreeId?: unknown): Destination => {
    const id = text(projectId);
    if (id === undefined) return { kind: 'unknown' };
    return isBotProjectId(id)
      ? { kind: 'none' }
      : {
          kind: 'project',
          projectId: id,
          worktreeId: text(worktreeId) ?? '',
        };
  };
  switch (action.type) {
    case 'app_advisor_prompt':
      return { kind: 'none' };
    case 'worktree_prompt':
      return project(action.workspaceId);
    case 'worktree_session_prompt':
      return project(action.workspaceId, action.worktreeId);
    case 'standalone_prompt':
      return project(STANDALONE_CHAT_PROJECT_ID, action.chatProjectId);
    case 'pipeline_execution_resume':
      return action.projectId === undefined || action.projectId === ''
        ? { kind: 'none' }
        : project(action.projectId, action.worktreeId);
    case 'worktree_pipeline': {
      const { target } = action;
      if (isRecord(target) && target.kind === 'global') return { kind: 'none' };
      return project(
        action.workspaceId,
        isRecord(target) ? target.taskId : undefined,
      );
    }
    default:
      return { kind: 'unknown' };
  }
}

export async function otherAccountUsedDataRoot(
  dataRoot: string,
  accountId: string,
  receipts: Receipts,
  activities: readonly OwnedScheduleFields[],
): Promise<boolean> {
  if (
    Object.keys(receipts.byAccount).some((id) => id !== accountId) ||
    activities.some((row) => namedAccounts(row).some((id) => id !== accountId))
  )
    return true;
  try {
    const selections = await readJson(join(dataRoot, 'workspace-context.json'));
    if (selections === undefined) return false;
    return (
      !isRecord(selections) ||
      !isRecord(selections.byAccount) ||
      Object.keys(selections.byAccount).some((id) => id !== accountId)
    );
  } catch {
    return true;
  }
}

function installReceipt(
  receipts: Receipts,
  id: string,
):
  | { readonly accountId: string; readonly owner: WorkspaceContext }
  | undefined {
  assertNoUnreadableProvenance(
    receipts,
    'automations',
    (row) =>
      Array.isArray(row.localResourceIds) && row.localResourceIds.includes(id),
  );
  for (const [accountId, rows] of Object.entries(receipts.byAccount)) {
    const receipt = rows
      .filter(isInstallReceipt)
      .find(
        (row) =>
          row.family === 'automations' &&
          row.localResourceIds?.includes(id) === true,
      );
    if (receipt) return { accountId, owner: receipt.ownerContext };
  }
  return undefined;
}

export function belongsReader(
  options: {
    readonly dataRoot: string;
    readonly personalOrgLink: PersonalOrgLinkResolver;
  },
  scope: ScheduleOwnershipScope,
  receipts: Receipts,
  othersSeen: boolean,
): (activity: OwnedScheduleFields) => Promise<ScheduleOwnership> {
  const owners = new Map<string, Promise<WorkspaceContext | null>>();
  const projectOwner = (
    projectId: string,
    worktreeId: string,
  ): Promise<WorkspaceContext | null> => {
    const key = JSON.stringify([projectId, worktreeId]);
    const known = owners.get(key);
    if (known) return known;
    let failed = false;
    const read = resolveShareRunWorkOwnerFromDataRoot(
      options.dataRoot,
      { projectId, worktreeId },
      {
        selectedOrganizationId:
          scope.context.kind === 'organization'
            ? scope.context.organizationId
            : null,
        resolvePersonalOrgLink: options.personalOrgLink,
        onReadFailure: () => {
          failed = true;
        },
      },
    ).then((owner): WorkspaceContext | null => {
      if (failed || owner.kind === 'unknown') return null;
      return owner.kind === 'organization'
        ? { kind: 'organization', organizationId: owner.organizationId }
        : PERSONAL_WORKSPACE_CONTEXT;
    });
    owners.set(key, read);
    return read;
  };

  return async (activity) => {
    if (
      activity.createdByAccountId !== undefined &&
      text(activity.createdByAccountId) === undefined
    )
      return 'unknown';
    const accounts = namedAccounts(activity);
    let receipt: ReturnType<typeof installReceipt>;
    try {
      receipt = installReceipt(receipts, activity.id);
    } catch {
      return 'unknown';
    }
    if (receipt) accounts.push(receipt.accountId);
    if (accounts.some((id) => id !== scope.accountId)) return 'theirs';

    const recorded: WorkspaceContext[] = [];
    for (const saved of [
      activity.executionContext,
      activity.publicInstallContext,
    ]) {
      if (saved === undefined) continue;
      const parsed =
        typeof saved === 'string' ? parseWorkspaceContext(saved) : null;
      if (parsed === null) return 'unknown';
      recorded.push(parsed);
    }
    if (receipt?.owner.kind === 'organization') recorded.push(receipt.owner);
    const destination = destinationOf(activity.action);
    if (destination.kind === 'unknown') return 'unknown';
    if (destination.kind === 'project') {
      const owner = await projectOwner(
        destination.projectId,
        destination.worktreeId,
      );
      if (owner === null) return 'unknown';
      recorded.push(owner);
    }
    if (recorded.length === 0) recorded.push(PERSONAL_WORKSPACE_CONTEXT);
    const matching = recorded.filter((owner) =>
      isSameWorkspaceContext(owner, scope.context),
    );
    if (matching.length === 0) return 'theirs';
    if (matching.length < recorded.length) return 'unknown';
    return othersSeen && accounts.length === 0 ? 'unknown' : 'ours';
  };
}
