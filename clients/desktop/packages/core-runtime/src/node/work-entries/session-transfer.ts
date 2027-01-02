import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { StorageOwnershipRow } from '../../storage/writer-authority';
import { assertExternalCoworkRoot } from '../workspace/cowork-folder';
import type { WorkEntryRegistryCodecRow } from './codec';
import type { W5WorkEntryHostOptions } from './daemon-host';
import { createWorkEntryCreateHandler } from './daemon-lifecycle-writes';
import type { WorkEntryLifecycleHost } from './lifecycle';
import type { WorkEntryRepository } from './repository';

export function bindTransferEntry(
  host: WorkEntryLifecycleHost,
  repository: WorkEntryRepository<WorkEntryRegistryCodecRow>,
  options: W5WorkEntryHostOptions,
  rows: readonly StorageOwnershipRow[],
  writer: string,
): ReturnType<typeof createWorkEntryCreateHandler> {
  return createWorkEntryCreateHandler({
    repository,
    isRetired: (workspaceId) => host.isRetired(workspaceId),
    resolveWorkspace: (workspaceId) => host.resolveWorkspace(workspaceId),
    assertWriteAdmitted() {
      const row = rows.find((item) => item.id === 'work_entries');
      if (
        !row?.currentWriters.includes('daemon') ||
        !row.admittedWriters?.includes(writer)
      )
        throw new Error('Work Entry storage is unavailable.');
    },
    assertBotAdmitsNewTask() {
      throw new Error('This project cannot receive a session.');
    },
    async assertCoworkFolderPresent(workspaceId) {
      const read = await options.readManifest(workspaceId);
      if (
        isBotProjectId(workspaceId) ||
        read.authority !== 'ok' ||
        read.document?.type !== 'cowork'
      )
        throw new Error('The project is unavailable.');
      const folder = read.document.externalPath ?? read.document.folderPath;
      if (folder !== undefined) {
        if (typeof folder !== 'string')
          throw new Error('Invalid project folder.');
        await assertExternalCoworkRoot(workspaceId, folder);
      }
    },
  });
}
