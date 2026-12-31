import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getWorkspacesRootDir } from './paths';
import {
  chatStorageScopeIds,
  readChatStorageDiscoveryIndex,
} from './chat-storage-discovery';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function chatFileHasUserMessage(filePath: string): Promise<boolean> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.tabs)) return false;
    return parsed.tabs.some(
      (tab) =>
        isRecord(tab) &&
        Array.isArray(tab.messages) &&
        tab.messages.some(
          (message) => isRecord(message) && message.role === 'user',
        ),
    );
  } catch {
    return false;
  }
}

let userMessageScan: Promise<boolean> | null = null;

export function hasEverSentChatMessage(): Promise<boolean> {
  userMessageScan ??= (async (): Promise<boolean> => {
    let workspaceIds: string[];
    try {
      const entries = await readdir(getWorkspacesRootDir(), {
        withFileTypes: true,
      });
      workspaceIds = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return false;
    }
    for (const workspaceId of workspaceIds) {
      const workspaceRoot = join(getWorkspacesRootDir(), workspaceId);
      const canonicalScopes = new Set(
        await chatStorageScopeIds(workspaceRoot).catch(() => []),
      );
      for (const scopeId of Array.from(canonicalScopes)) {
        try {
          const index = await readChatStorageDiscoveryIndex(
            workspaceRoot,
            scopeId,
          );
          if (
            index.tabs.some(
              (tab) =>
                isRecord(tab.transcript) &&
                typeof tab.transcript.userMessageCount === 'number' &&
                tab.transcript.userMessageCount > 0,
            )
          )
            return true;
        } catch {}
      }
      const chatsDir = join(getWorkspacesRootDir(), workspaceId, 'chats');
      let chatFiles: string[];
      try {
        chatFiles = await readdir(chatsDir);
      } catch {
        continue;
      }
      for (const chatFile of chatFiles) {
        if (!chatFile.endsWith('.json')) continue;
        if (canonicalScopes.has(chatFile.slice(0, -5))) continue;
        if (await chatFileHasUserMessage(join(chatsDir, chatFile))) return true;
      }
    }
    return false;
  })();
  return userMessageScan;
}

export function resetChatHistoryScanForTests(): void {
  userMessageScan = null;
}
