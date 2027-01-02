import { join } from 'node:path';
import {
  CORE_WORKTREE_SLASH_COMMANDS_MAX,
  type CoreWorktreeSlashCommandsListResult,
} from '@canopy/protocol/canopy-core';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeSavedReferencesOfRow } from '../w5/worktree-storage-keys';
import { storageUnavailable } from './worktree-effective';

type Command = CoreWorktreeSlashCommandsListResult['commands'][number];

const NONE: CoreWorktreeSlashCommandsListResult = {
  discovered: false,
  commands: [],
};
const TEXT_MAX = 65_536;
const PROVIDER_RE = /^[a-z][a-z0-9-]{0,63}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= TEXT_MAX;

function commandOf(entry: unknown): Command | null {
  if (!isRecord(entry) || !text(entry.name)) return null;
  const { name, description, displayName, insertText } = entry;
  return {
    name,
    ...(text(description) ? { description } : {}),
    ...(text(displayName) && displayName ? { displayName } : {}),
    ...(text(insertText) && insertText ? { insertText } : {}),
  };
}

export function projectSlashCommandDiscovery(
  discovery: unknown,
): CoreWorktreeSlashCommandsListResult {
  if (!isRecord(discovery) || !Array.isArray(discovery.slashCommands))
    return NONE;
  const commands = discovery.slashCommands
    .map(commandOf)
    .filter((command): command is Command => command !== null)
    .slice(0, CORE_WORKTREE_SLASH_COMMANDS_MAX);
  const { providerType } = discovery;
  return {
    discovered: true,
    ...(typeof providerType === 'string' && PROVIDER_RE.test(providerType)
      ? { providerType }
      : {}),
    commands,
  };
}

export function createWorktreeSlashCommandsReader(options: {
  readonly dataRoot: string;
}): (params: {
  readonly workspaceId: string;
  readonly worktreeId: string;
}) => Promise<CoreWorktreeSlashCommandsListResult> {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const index = readers.index(() => undefined);
  const worktreeLists = readers.worktrees((row) => row);

  return async ({ workspaceId, worktreeId }) => {
    const indexRead = await index.readStored();
    if (indexRead.authority === 'unreadable') throw storageUnavailable();
    if (!indexRead.entries.some((row) => row.id === workspaceId)) return NONE;
    const list = await worktreeLists.read(workspaceId);
    if (list.authority === 'unreadable') throw storageUnavailable();
    if (list.authority !== 'ok') return NONE;
    const row = list.worktrees.find((candidate) =>
      worktreeSavedReferencesOfRow(candidate).includes(worktreeId),
    );
    if (!row) {
      if (!list.complete) throw storageUnavailable();
      return NONE;
    }
    return projectSlashCommandDiscovery(
      (row as unknown as Record<string, unknown>).discovery,
    );
  };
}
