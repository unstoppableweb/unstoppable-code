import path from 'node:path';
import { isPathInside } from '../path-safety';
import { isoFromMs, laterIso } from './file-head';
import { isOpenCodeSnapshot, type OpenCodeSession } from './opencode-store';
import { resolveOpenCodeDatabasePath } from './provider-paths';
import type { StoreReadRunner } from './store-read-runner';
import { readStoreSnapshot } from './store-snapshot-read';
import {
  DEFAULT_DISCOVERY_LIMITS,
  type AdapterResult,
  type DiscoveredRoot,
  type DiscoveredSession,
  type DiscoveryDiagnostic,
  type DiscoveryEnvironment,
} from './types';

export interface OpenCodeDiscoveryOptions {
  runner: StoreReadRunner;
  excludedRoots: string[];
  ownSessionIds: ReadonlySet<string>;
  env: DiscoveryEnvironment;
  productName: string;
  signal: AbortSignal;
}

function sessionFor(
  session: OpenCodeSession,
  dbPath: string,
): DiscoveredSession {
  return {
    id: session.id,
    storeId: session.id,
    provider: 'opencode',
    surface: 'opencode',
    kind: 'opencode-session',
    cwd: session.directory,
    sourcePath: dbPath,
    title: session.title?.trim() || null,
    startedAt: isoFromMs(session.timeCreated),
    lastActivityAt: isoFromMs(session.timeUpdated),
    sizeBytes: session.messageBytes,
    native: true,
    archived: session.timeArchived !== null,
  };
}

function isFilesystemRoot(candidate: string): boolean {
  return path.parse(candidate).root === candidate;
}

function latestActivity(sessions: DiscoveredSession[]): string | null {
  return sessions.reduce<string | null>(
    (latest, session) => laterIso(latest, session.lastActivityAt),
    null,
  );
}

export async function discoverOpenCodeProjects(
  options: OpenCodeDiscoveryOptions,
): Promise<AdapterResult> {
  const dbPath = resolveOpenCodeDatabasePath(options.env);
  const diagnostics: DiscoveryDiagnostic[] = [];

  const result = await readStoreSnapshot(
    options.runner,
    {
      store: 'opencode',
      dbPath,
      mode: 'snapshot',
      maxSessions: DEFAULT_DISCOVERY_LIMITS.maxSessionFiles,
    },
    {
      source: 'opencode',
      label: 'OpenCode',
      productName: options.productName,
      guard: isOpenCodeSnapshot,
      signal: options.signal,
    },
  );
  if (result.kind === 'absent')
    return { roots: [], diagnostics, detected: false };
  if (result.kind === 'failed') {
    diagnostics.push(result.diagnostic);
    return { roots: [], diagnostics, detected: true };
  }
  const { snapshot } = result;

  const sessionsByProject = new Map<string, DiscoveredSession[]>();
  for (const session of snapshot.sessions) {
    if (session.messageBytes === 0) continue;
    if (options.ownSessionIds.has(session.id)) continue;
    if (
      options.excludedRoots.some((excluded) =>
        isPathInside(excluded, session.directory),
      )
    )
      continue;
    const list = sessionsByProject.get(session.projectId) ?? [];
    list.push(sessionFor(session, dbPath));
    sessionsByProject.set(session.projectId, list);
  }

  const roots: DiscoveredRoot[] = [];
  let rootlessSessions = 0;
  for (const project of snapshot.projects) {
    const sessions = sessionsByProject.get(project.id);
    if (!sessions || sessions.length === 0) continue;
    if (!isFilesystemRoot(project.worktree)) {
      roots.push({
        provider: 'opencode',
        surface: 'opencode',
        rootPath: project.worktree,
        displayName: project.name ?? undefined,
        lastActivityAt: latestActivity(sessions),
        sessions,
      });
      continue;
    }
    const byDirectory = new Map<string, DiscoveredSession[]>();
    for (const session of sessions) {
      if (isFilesystemRoot(session.cwd)) {
        rootlessSessions += 1;
        continue;
      }
      const list = byDirectory.get(session.cwd) ?? [];
      list.push(session);
      byDirectory.set(session.cwd, list);
    }
    for (const [directory, folderSessions] of byDirectory) {
      roots.push({
        provider: 'opencode',
        surface: 'opencode',
        rootPath: directory,
        lastActivityAt: latestActivity(folderSessions),
        sessions: folderSessions,
      });
    }
  }
  if (rootlessSessions > 0) {
    diagnostics.push({
      source: 'opencode',
      message: `${rootlessSessions} OpenCode ${rootlessSessions === 1 ? 'chat' : 'chats'} started outside any folder ${rootlessSessions === 1 ? 'was' : 'were'} skipped.`,
    });
  }

  return { roots, diagnostics, detected: true };
}
