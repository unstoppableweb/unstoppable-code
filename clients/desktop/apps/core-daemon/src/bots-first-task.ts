import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { writeBotFileAtomically } from '@canopy/core-runtime/node/bots/registry-store';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForCustomBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { daemonBotStorageAuthority } from './chat-repository-port';
import { createDaemonWorkEntryLifecycleHosts } from './work-entry-lifecycle-writes';

export type CommitBotFirstTask = (
  botId: BotId,
  assertCurrent: () => void,
) => Promise<void>;

async function isPresent(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return false;
    throw error;
  }
}

export function createCommitBotFirstTask(
  dataRoot: string,
  host: {
    readonly os: PlatformOperatingSystem;
    readonly flush?: typeof flushDirectory;
  },
): CommitBotFirstTask {
  const flush = host.flush ?? flushDirectory;
  const bots = daemonBotStorageAuthority(dataRoot);
  const { repository } = createDaemonWorkEntryLifecycleHosts({
    dataRoot,
    desktopLifecycle: true,
  });
  return async (botId, assertCurrent) => {
    if (botId === APP_ADVISOR_BOT_ID) return;
    const projectId = projectIdForCustomBotId(botId);
    const record = join(
      dataRoot,
      'app-workspaces',
      projectId,
      'first-task-committed',
    );
    await bots.guardStorage(projectId, [record]);
    if (await isPresent(record)) return;
    const taskId = `task-${botId.slice('bot_'.length)}`;
    validateId(taskId, 'work entry id');
    await repository.transact(projectId, async (tx) => {
      assertCurrent();
      if (await repository.exists(projectId)) return;
      const createdAt = new Date().toISOString();
      await tx.write(
        {
          version: 1,
          entries: [{ id: taskId, createdAt, lastTouchedAt: createdAt }],
          firstTaskCommitted: true,
        },
        { newItemId: taskId, assertCanCommit: assertCurrent },
      );
    });
    assertCurrent();
    await writeBotFileAtomically(record, '', {
      durable: true,
      syncDirectory: async (directory) => {
        await flush(directory, { os: host.os });
      },
    });
  };
}
