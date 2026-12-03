import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import { join, resolve } from 'node:path';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import {
  createW5RecordImageReaders,
  w5IndexImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  isProfileId,
  isProfileRecord,
  type BrowserTaskScope,
} from '@canopy/protocol/browser-profiles';
import { readProfileJson, readProfileText } from './storage';

export interface BrowserTaskOwner {
  scope: BrowserTaskScope;
  projectId: string;
  worktreeId: string;
  createdAt: string;
}

function invalidRegistry(): never {
  throw new BrowserProfileError(
    'recovery_required',
    'The browser task registry is unavailable or damaged. Browser data was preserved.',
  );
}

function workspacesRoot(dataRoot: string): string {
  return resolve(dataRoot, 'workspaces');
}

/** A direct read of a W5 record image, within the metadata size limit. */
async function readRecordImage(path: string): Promise<W5FileRead> {
  const raw = await readProfileText(path);
  return raw === undefined ? { state: 'absent' } : { state: 'present', raw };
}

async function workspaceRows(
  dataRoot: string,
): Promise<Array<{ id: string; type: string }>> {
  const index = readWorkspaceIndex(
    await readRecordImage(w5IndexImagePath(workspacesRoot(dataRoot))),
    () => undefined,
  );
  if (index.authority === 'absent' || index.authority === 'unreadable')
    invalidRegistry();
  // Every entry in file order, not the reader's `partial` split: an entry
  // without a name or color still names a project here, and the first
  // entry for an id wins.
  const listed: unknown = index.document?.workspaces;
  if (!Array.isArray(listed)) invalidRegistry();
  return listed.map((entry: unknown) => {
    if (
      !isProfileRecord(entry) ||
      !isProfileId(entry.id) ||
      !['single-repo', 'multi-repo', 'cowork'].includes(String(entry.type))
    )
      invalidRegistry();
    return { id: entry.id, type: String(entry.type) };
  });
}

async function ownersInWorkspace(
  dataRoot: string,
  projectId: string,
  type: string,
  allowMissing = false,
): Promise<BrowserTaskOwner[]> {
  const botProject = isBotProjectId(projectId);
  // Default Bot only: its task scope has no Bot ID field.
  const advisor = projectId === APP_ADVISOR_PROJECT_ID;
  if (botProject || type === 'cowork') {
    // Work entries are not a W5 record namespace.
    const value = await readProfileJson(
      join(
        dataRoot,
        botProject ? 'app-workspaces' : 'workspaces',
        projectId,
        'work-entries.json',
      ),
    );
    if (value === undefined) {
      if (allowMissing) return [];
      invalidRegistry();
    }
    if (
      !isProfileRecord(value) ||
      value.version !== 1 ||
      !Array.isArray(value.entries)
    )
      invalidRegistry();
    return value.entries.map((row) => {
      if (
        !isProfileRecord(row) ||
        !isProfileId(row.id) ||
        typeof row.createdAt !== 'string' ||
        !row.createdAt
      )
        invalidRegistry();
      const scope: BrowserTaskScope = advisor
        ? { kind: 'app_advisor_work_entry', workEntryId: row.id }
        : {
            kind: 'cowork_work_entry',
            workspaceId: projectId,
            workEntryId: row.id,
          };
      return { scope, projectId, worktreeId: row.id, createdAt: row.createdAt };
    });
  }

  const list = await createW5RecordImageReaders({
    root: () => workspacesRoot(dataRoot),
    store: { read: readRecordImage },
  })
    .worktrees((row) => row)
    .read(projectId);
  if (list.authority === 'absent') {
    if (allowMissing) return [];
    invalidRegistry();
  }
  if (list.authority !== 'ok' || !list.complete) invalidRegistry();
  return list.worktrees.map((row) => ({
    scope: { kind: 'worktree', projectId, worktreeId: row.uuid },
    projectId,
    worktreeId: row.uuid,
    createdAt: row.createdAt,
  }));
}

/** No lenient registry readers: corruption must not look like owner deletion. */
export async function resolveBrowserTaskOwner(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<BrowserTaskOwner | null> {
  if (!isProfileId(projectId) || !isProfileId(worktreeId))
    throw new BrowserProfileError(
      'invalid_request',
      'Invalid browser task identity.',
    );
  const currentWorktreeId = worktreeIdForSavedReference(projectId, worktreeId);
  const type = isBotProjectId(projectId)
    ? 'cowork'
    : (await workspaceRows(dataRoot)).find((row) => row.id === projectId)?.type;
  if (!type) return null;
  return (
    (await ownersInWorkspace(dataRoot, projectId, type)).find(
      (owner) => owner.worktreeId === currentWorktreeId,
    ) ?? null
  );
}

export async function listBrowserTaskOwners(
  dataRoot: string,
  projectId: string,
  allowMissingRegistry = false,
): Promise<BrowserTaskOwner[]> {
  if (!isProfileId(projectId))
    throw new BrowserProfileError(
      'invalid_request',
      'Invalid browser project identity.',
    );
  const type = isBotProjectId(projectId)
    ? 'cowork'
    : (await workspaceRows(dataRoot)).find((row) => row.id === projectId)?.type;
  return type
    ? ownersInWorkspace(dataRoot, projectId, type, allowMissingRegistry)
    : [];
}

export function legacyBrowserPartition(
  projectId: string,
  worktreeId: string,
): string {
  // A legacy partition predates task profiles and is named by the worktree's
  // ID of that time, which phase 06 keeps as its storage key.
  const storageKey = worktreeStorageKey(projectId, worktreeId);
  return `persist:canopy-browser-${encodeURIComponent(projectId)}-${encodeURIComponent(storageKey)}`;
}

/** Only inspect registries whose project prefix could alias the legacy locator. */
export async function legacyBrowserPartitionOwners(
  dataRoot: string,
  partition: string,
): Promise<BrowserTaskOwner[]> {
  const workspaces = [
    ...(await workspaceRows(dataRoot)),
    { id: 'app-advisor', type: 'cowork' },
  ];
  const owners: BrowserTaskOwner[] = [];
  for (const workspace of workspaces) {
    if (
      !partition.startsWith(
        `persist:canopy-browser-${encodeURIComponent(workspace.id)}-`,
      )
    )
      continue;
    owners.push(
      ...(
        await ownersInWorkspace(dataRoot, workspace.id, workspace.type)
      ).filter(
        (owner) =>
          legacyBrowserPartition(owner.projectId, owner.worktreeId) ===
          partition,
      ),
    );
  }
  return owners;
}

/**
 * Every scope {@link browserTaskOwnerIds} maps to this pair. An owner already
 * removed from its registry no longer says which kind of task it was.
 */
export function browserTaskScopesForOwnerIds(
  projectId: string,
  worktreeId: string,
): BrowserTaskScope[] {
  const scopes: BrowserTaskScope[] = [
    { kind: 'worktree', projectId, worktreeId },
    {
      kind: 'cowork_work_entry',
      workspaceId: projectId,
      workEntryId: worktreeId,
    },
  ];
  // Default Bot only: this legacy task scope has no Bot ID field.
  if (projectId === APP_ADVISOR_PROJECT_ID)
    scopes.push({ kind: 'app_advisor_work_entry', workEntryId: worktreeId });
  return scopes;
}

export function browserTaskOwnerIds(scope: BrowserTaskScope): {
  projectId: string;
  worktreeId: string;
} {
  switch (scope.kind) {
    case 'worktree':
      return { projectId: scope.projectId, worktreeId: scope.worktreeId };
    case 'cowork_work_entry':
      return { projectId: scope.workspaceId, worktreeId: scope.workEntryId };
    case 'app_advisor_work_entry':
      return { projectId: 'app-advisor', worktreeId: scope.workEntryId };
  }
}
