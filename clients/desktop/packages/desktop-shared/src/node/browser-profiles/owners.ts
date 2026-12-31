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
  botHasPrimary,
  createDefaultBotRecord,
  parseRegistryFile,
} from '@canopy/core-runtime/node/bots/registry-store';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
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

function entryScope(projectId: string, entryId: string): BrowserTaskScope {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? { kind: 'app_advisor_work_entry', workEntryId: entryId }
    : {
        kind: 'cowork_work_entry',
        workspaceId: projectId,
        workEntryId: entryId,
      };
}

async function botPrimaryOwner(
  dataRoot: string,
  projectId: string,
  retained: boolean,
  requirePrimary = true,
): Promise<BrowserTaskOwner | null> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return null;
  const value = await readProfileJson(join(dataRoot, 'bots.json'));
  let record: BotRecord | undefined;
  if (value === undefined) {
    record =
      projectId === APP_ADVISOR_PROJECT_ID
        ? createDefaultBotRecord()
        : undefined;
  } else {
    const registry = parseRegistryFile(value);
    if (registry.kind !== 'valid') invalidRegistry();
    record = registry.records.find((bot) => bot.botId === botId);
  }
  if (
    record === undefined ||
    (!retained &&
      (record.deletedAt !== null || (requirePrimary && !botHasPrimary(record))))
  )
    return null;
  return {
    scope: entryScope(projectId, BOT_PRIMARY_SCOPE_ID),
    projectId,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    createdAt: record.createdAt,
  };
}

export function resolveBotBrowserProfileOwner(
  dataRoot: string,
  projectId: string,
): Promise<BrowserTaskOwner | null> {
  if (!isProfileId(projectId))
    throw new BrowserProfileError(
      'invalid_request',
      'Invalid browser project identity.',
    );
  return botPrimaryOwner(dataRoot, projectId, false, false);
}

export async function listLiveBots(
  dataRoot: string,
): Promise<{ botId: BotRecord['botId']; name: string }[]> {
  const value = await readProfileJson(join(dataRoot, 'bots.json'));
  let records: BotRecord[];
  if (value === undefined) {
    records = [createDefaultBotRecord()];
  } else {
    const registry = parseRegistryFile(value);
    if (registry.kind !== 'valid') invalidRegistry();
    records = registry.records;
  }
  return records
    .filter((record) => record.deletedAt === null)
    .map(({ botId, name }) => ({ botId, name }));
}

function isBotPrimaryScope(projectId: string, worktreeId: string): boolean {
  return isBotProjectId(projectId) && worktreeId === BOT_PRIMARY_SCOPE_ID;
}

export function isBotPrimaryBrowserOwner(owner: BrowserTaskOwner): boolean {
  return isBotPrimaryScope(owner.projectId, owner.worktreeId);
}

export function ownsLegacyBrowserPartition(owner: BrowserTaskOwner): boolean {
  return !isBotPrimaryScope(owner.projectId, owner.worktreeId);
}

async function ownersInWorkspace(
  dataRoot: string,
  projectId: string,
  type: string,
  allowMissing = false,
): Promise<BrowserTaskOwner[]> {
  const botProject = isBotProjectId(projectId);
  if (botProject || type === 'cowork') {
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
    const owners: BrowserTaskOwner[] = [];
    for (const row of value.entries) {
      if (
        !isProfileRecord(row) ||
        !isProfileId(row.id) ||
        typeof row.createdAt !== 'string' ||
        !row.createdAt
      )
        invalidRegistry();
      if (botProject && row.id === BOT_PRIMARY_SCOPE_ID) continue;
      owners.push({
        scope: entryScope(projectId, row.id),
        projectId,
        worktreeId: row.id,
        createdAt: row.createdAt,
      });
    }
    return owners;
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

export function resolveBrowserTaskOwner(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<BrowserTaskOwner | null> {
  return resolveOwner(dataRoot, projectId, worktreeId, false);
}

export function resolveRetainedBrowserTaskOwner(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
): Promise<BrowserTaskOwner | null> {
  return resolveOwner(dataRoot, projectId, worktreeId, true);
}

async function resolveOwner(
  dataRoot: string,
  projectId: string,
  worktreeId: string,
  retained: boolean,
): Promise<BrowserTaskOwner | null> {
  if (!isProfileId(projectId) || !isProfileId(worktreeId))
    throw new BrowserProfileError(
      'invalid_request',
      'Invalid browser task identity.',
    );
  if (isBotPrimaryScope(projectId, worktreeId))
    return botPrimaryOwner(dataRoot, projectId, retained);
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
  if (isBotProjectId(projectId)) {
    const primary = await botPrimaryOwner(dataRoot, projectId, false);
    const entries = await ownersInWorkspace(
      dataRoot,
      projectId,
      'cowork',
      allowMissingRegistry,
    );
    return primary ? [primary, ...entries] : entries;
  }
  const type = (await workspaceRows(dataRoot)).find(
    (row) => row.id === projectId,
  )?.type;
  return type
    ? ownersInWorkspace(dataRoot, projectId, type, allowMissingRegistry)
    : [];
}

export function legacyBrowserPartition(
  projectId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(projectId, worktreeId);
  return `persist:canopy-browser-${encodeURIComponent(projectId)}-${encodeURIComponent(storageKey)}`;
}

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
