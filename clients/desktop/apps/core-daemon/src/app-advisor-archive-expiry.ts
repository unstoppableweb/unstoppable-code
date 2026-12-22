import {
  assertChatStorageWriteAllowed,
  isAgentDaemonHostingRequired,
} from '@canopy/core-runtime/node/agent/hosting';
import type { CoreAppAdvisorWorkspaceModuleOptions } from '@canopy/core-runtime/node/app-advisor';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import type { DaemonAgentHost } from './agent-host';
import { assertNoSymlinkChain } from './chat-host-reads';

export function createAdvisorArchiveExpiry(options: {
  dataRoot: string;
  ownership: readonly StorageOwnershipRow[];
  readEntries: (
    workspaceId: string,
    signal?: AbortSignal,
  ) => Promise<readonly { id: string }[]>;
  getHost: () => DaemonAgentHost | undefined;
}): NonNullable<CoreAppAdvisorWorkspaceModuleOptions['expireArchives']> {
  return async (beforeMs, signal, checkActive) => {
    const present = await assertNoSymlinkChain(
      options.dataRoot,
      ['app-workspaces', APP_ADVISOR_PROJECT_ID, 'work-entries.json'],
      'file',
      options.dataRoot,
    );
    const entries = present
      ? await options.readEntries(APP_ADVISOR_PROJECT_ID, signal)
      : [];
    const entryIds = new Set(entries.map(({ id }) => id));
    entryIds.add(APP_ADVISOR_WORKTREE_ID);
    for (const id of entryIds) validateChatScopeIds(APP_ADVISOR_PROJECT_ID, id);
    checkActive();
    // Select by writer admission alone. A missing or stopped daemon chat host
    // must never turn a daemon-owned commit into an Electron write.
    if (!isAgentDaemonHostingRequired(options.ownership)) {
      assertChatStorageWriteAllowed('electron_main', options.ownership);
      return { entryIds: [...entryIds], beforeMs };
    }
    const host = options.getHost();
    if (!host?.expireAppAdvisorArchives)
      throw new Error('Chat host unavailable');
    for (const entryId of entryIds) {
      checkActive();
      await host.expireAppAdvisorArchives(entryId, beforeMs, checkActive);
    }
    return null;
  };
}
