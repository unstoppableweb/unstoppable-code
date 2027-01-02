import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedCoworkWorkspace({
  userDataDir,
  workspaceId = 'seeded-cowork',
  name = 'Seeded Cowork',
  color = '#7C9B6D',
  collapsed = true,
  chatId = 'seeded-cowork-chat',
  chatTitle = 'Seeded Cowork Chat',
  externalPath,
  providerType = 'codex',
  defaultModel = 'gpt-6-luna',
  seedMessage = true,
  seededFromBlueprintExternalId,
  starterPrompts,
  defaultPluginSelections,
  mergeIndex = false,
}) {
  const workspacesRoot = path.join(userDataDir, 'workspaces');
  const createdAt = '2026-05-01T12:00:00.000Z';

  const indexPath = path.join(workspacesRoot, 'index.json');
  const existing =
    mergeIndex && existsSync(indexPath)
      ? JSON.parse(readFileSync(indexPath, 'utf8')).workspaces.filter(
          (entry) => entry.id !== workspaceId,
        )
      : [];
  writeJson(indexPath, {
    version: 1,
    workspaces: [
      ...existing,
      {
        id: workspaceId,
        name,
        type: 'cowork',
        color,
        collapsed,
        order: existing.length,
      },
    ],
  });

  const workspaceDir = path.join(workspacesRoot, workspaceId);
  writeJson(path.join(workspaceDir, 'workspace.json'), {
    version: 1,
    type: 'cowork',
    repos: [],
    ...(externalPath !== undefined ? { externalPath } : {}),
    ...(defaultPluginSelections !== undefined
      ? { defaultPluginSelections }
      : {}),
    ...(seededFromBlueprintExternalId !== undefined
      ? { seededFromBlueprintExternalId }
      : {}),
    cowork: {
      createdAt,
      ...(defaultModel !== null ? { defaultModel } : {}),
      ...(starterPrompts !== undefined ? { starterPrompts } : {}),
      searchIndexingEnabled: true,
      archiveRetentionDays: null,
    },
  });
  writeJson(path.join(workspaceDir, 'chats', 'home.json'), {
    version: 1,
    activeTabId: chatId,
    tabs: [
      {
        id: chatId,
        title: chatTitle,
        description: `${chatTitle} conversation`,
        createdAt,
        providerType,
        planMode: false,
        proposalMode: 'optional',
        thinkingLevel: 'high',
        messages: seedMessage
          ? [
              {
                id: `${chatId}-user-1`,
                role: 'user',
                blocks: [{ type: 'text', text: 'Hello from the seeded chat.' }],
                timestamp: Date.parse('2026-05-01T12:01:00.000Z'),
              },
            ]
          : [],
      },
    ],
  });
  writeJson(path.join(workspaceDir, 'chat-history', chatId, 'meta.json'), {
    version: 1,
    id: chatId,
    title: chatTitle,
    description: `${chatTitle} conversation`,
    createdAt,
    messageCount: seedMessage ? 1 : 0,
    lastMessageAt: createdAt,
    providerType,
    archived: false,
  });

  return { workspaceId, chatId };
}
