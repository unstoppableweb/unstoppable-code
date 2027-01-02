import { safeRealpath } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import type { CoreWorkspaceExternalProjectHistoryChat } from '@canopy/protocol/canopy-core';
import type { ExternalProjectCandidate } from '@canopy/desktop-shared/types';
import { isPathInside } from '../lib/path-safety';
import type {
  ChatHistoryChatInput,
  ChatHistoryProfileInput,
  ChatHistoryProjectInput,
} from '../memory/local/chat-history-profile';
import { isNetworkPathSpelling } from '../plugins/codex-marketplace-paths';
import type { DiscoveredSession } from './types';

function overlapsPrivateRoot(
  privateRoots: readonly string[],
  folder: string,
): boolean {
  return privateRoots.some(
    (root) => isPathInside(root, folder) || isPathInside(folder, root),
  );
}

async function privateFolders(
  history: readonly CoreWorkspaceExternalProjectHistoryChat[],
  privateRoots: readonly string[],
): Promise<ReadonlySet<string>> {
  if (privateRoots.length === 0) return new Set();
  const folders = Array.from(new Set(history.map((chat) => chat.cwd)));
  const matches = await Promise.all(
    folders.map(
      async (folder) =>
        overlapsPrivateRoot(privateRoots, folder) ||
        (!isNetworkPathSpelling(folder) &&
          overlapsPrivateRoot(privateRoots, await safeRealpath(folder))),
    ),
  );
  return new Set(folders.filter((_, index) => matches[index]));
}

function projectsWithHistory(
  candidates: readonly ExternalProjectCandidate[],
  sessionsByCandidate: ReadonlyMap<string, readonly DiscoveredSession[]>,
  privateRoots: readonly string[],
): {
  projects: ChatHistoryProjectInput[];
  projectBySession: Map<string, string>;
  privateSessions: ReadonlySet<string>;
} {
  const projects: ChatHistoryProjectInput[] = [];
  const projectBySession = new Map<string, string>();
  const privateSessions = new Set<string>();
  for (const candidate of candidates) {
    const sessions = sessionsByCandidate.get(candidate.id) ?? [];
    const candidatePaths = [
      candidate.rootPath,
      ...candidate.linkedWorktreePaths,
      ...sessions.map((session) => session.cwd),
    ];
    if (
      candidatePaths.some((folder) => overlapsPrivateRoot(privateRoots, folder))
    ) {
      if (privateRoots.some((root) => isPathInside(root, candidate.rootPath)))
        for (const session of sessions) privateSessions.add(session.id);
      continue;
    }
    if (candidate.providers.length === 0 || candidate.sessionCount === 0) {
      continue;
    }
    projects.push({
      name: candidate.displayName,
      chatCount: candidate.sessionCount,
    });
    for (const session of sessions) {
      if (!projectBySession.has(session.id)) {
        projectBySession.set(session.id, candidate.displayName);
      }
    }
  }
  return { projects, projectBySession, privateSessions };
}

export async function collectChatHistoryProfileInput(options: {
  history: readonly CoreWorkspaceExternalProjectHistoryChat[];
  candidates: readonly ExternalProjectCandidate[];
  sessionsByCandidate: ReadonlyMap<string, readonly DiscoveredSession[]>;
  privateRoots?: readonly string[];
}): Promise<ChatHistoryProfileInput> {
  const privateRoots = options.privateRoots ?? [];
  const { projects, projectBySession, privateSessions } = projectsWithHistory(
    options.candidates,
    options.sessionsByCandidate,
    privateRoots,
  );
  const leftOutFolders = await privateFolders(options.history, privateRoots);
  const chats: ChatHistoryChatInput[] = [];
  for (const session of options.history) {
    if (privateSessions.has(session.id) || leftOutFolders.has(session.cwd))
      continue;
    const project = projectBySession.get(session.id);
    chats.push({
      title: session.title,
      ...(project ? { project } : {}),
      lastActivityAt: session.lastActivityAt,
    });
  }
  return { projects, chats };
}
