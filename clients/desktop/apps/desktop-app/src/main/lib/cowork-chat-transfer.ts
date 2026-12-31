import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { chatEvidenceFileHasVerification } from '../feedback/feedback-chat-evidence';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import './chat-storage-host-ports';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import { openStandaloneHistorySnapshot } from './standalone-history';
import { isErrnoException } from './type-guards';
import { portableChatMessage } from './portable-chat-message';
import { validateId } from './validation';

export async function withTransferStaging<T>(
  fn: (directory: string) => Promise<T>,
  parent: string = tmpdir(),
): Promise<T> {
  const directory = await mkdtemp(join(parent, 'cowork-project-transfer-'));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function keepEvidence(path: string): Promise<boolean> {
  return !(await chatEvidenceFileHasVerification(path));
}

export function copyPortableChatScope(
  source: ChatStorageV2,
  destination: ChatStorageV2,
  stripHistoryApprovals = false,
): Promise<void> {
  return source.copyTo(
    destination,
    stripHistoryApprovals
      ? ({ archive }) => {
          for (const { tab } of archive.archived) {
            delete tab.approvalMode;
            delete tab.sessionApprovalRules;
          }
        }
      : undefined,
    { projectMessage: portableChatMessage, keepEvidence },
  );
}

// Only settle journals in a private import/migration copy. Live capture already
// checkpoints under the repository's scope lease.
export async function flushStagedScope(store: ChatStorageV2): Promise<void> {
  const backend = new ChatStateV2Backend(
    store,
    (await store.journalFile()) ? { deltaJournal: {} } : {},
  );
  try {
    await backend.flush();
  } finally {
    backend.releaseJournal();
    // A private copy: nobody else writes it, and its folder is deleted next.
    await releaseChatScopeWriterLock(store.directory);
  }
}

export async function copyPortableHistory(
  source: string,
  destination: string,
  importing: boolean,
): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const src = join(source, entry.name);
    const dst = join(destination, entry.name);
    if (!entry.isDirectory()) {
      await cp(src, dst);
      continue;
    }
    const chatId = entry.name;
    validateId(chatId, 'chatId');
    await withTransferStaging(async (staging) => {
      const stagedChat = join(staging, chatId);
      // Never open a writer lock file: reading one this process holds would
      // release it, and a lock means nothing in another data root.
      await cp(src, stagedChat, {
        recursive: true,
        filter: (path) =>
          !path.split(sep).includes(CHAT_SCOPE_WRITER_LOCKS_DIRECTORY),
      });
      const snapshot = join(stagedChat, 'conversation.json');
      const candidate = new ChatStorageV2(stagedChat, chatId, [snapshot]);
      const store = (await candidate.journalFile())
        ? candidate
        : await openStandaloneHistorySnapshot(chatId, snapshot);
      await mkdir(dst, { recursive: true });
      if (store) {
        await flushStagedScope(store);
        await copyPortableChatScope(
          store,
          new ChatStorageV2(dst, chatId),
          importing,
        );
      }
      // Keep ordinary summary, metadata and other archive sidecars. A legacy
      // snapshot is represented by the projected canonical store, never copied.
      for (const sidecar of await readdir(stagedChat)) {
        if (
          [
            'conversation.json',
            'chat-storage-v2',
            'chat-storage-manifests',
            CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
          ].includes(sidecar)
        )
          continue;
        const path = join(stagedChat, sidecar);
        if (
          sidecar.startsWith('conversation.json.') &&
          !(await keepEvidence(path))
        )
          continue;
        await cp(path, join(dst, sidecar), { recursive: true });
      }
    });
  }
}

/** Publish a fully validated history into a newly scaffolded workspace. */
export async function installPreparedHistory(
  source: string,
  destination: string,
): Promise<void> {
  await withTransferStaging(async (staging) => {
    const local = join(staging, 'chat-history');
    try {
      await rename(source, local);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EXDEV') throw error;
      await cp(source, local, { recursive: true });
    }
    // Windows requires the destination to be absent. Only remove an empty scaffold.
    try {
      await rmdir(destination);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
    await rename(local, destination);
  }, dirname(destination));
}
