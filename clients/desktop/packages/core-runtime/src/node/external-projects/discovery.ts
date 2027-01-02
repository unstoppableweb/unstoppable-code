import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  CORE_WORKSPACE_EXTERNAL_PROJECT_PROVIDERS as EXTERNAL_PROJECT_PROVIDERS,
  type CoreWorkspaceExternalProjectCandidate as ExternalProjectCandidate,
  type CoreWorkspaceExternalProjectDiscoveryScanParams as ScanParams,
  type CoreWorkspaceExternalProjectDiscoveryScanResult as ScanResult,
  type CoreWorkspaceExternalProjectHistoryChat as HistoryChat,
  type CoreWorkspaceExternalProjectLedger as ExternalProjectImportLedger,
  type CoreWorkspaceExternalProjectProvider as ExternalProjectProvider,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { readGitHeadState } from '../git/head-state';
import { isPathInside } from '../path-safety';
import { discoverClaudeProjects } from './claude-discovery';
import { discoverCodexProjects } from './codex-discovery';
import { collectExcludedRoots, safeRealpath } from './excluded-roots';
import { findNestedRepositories } from './nested-repositories';
import {
  normalizeDiscoveredRoots,
  preferredSession,
  type ExistingWorkspaceIdentity,
  type NormalizeDeps,
} from './normalize';
import { discoverOpenCodeProjects } from './opencode-discovery';
import { collectOwnOpenCodeSessionIds } from './own-opencode-sessions';
import {
  resolveClaudeDesktopCoworkSessionsDir,
  resolveClaudeDesktopDataDir,
  resolveOpenCodeDatabasePath,
} from './provider-paths';
import {
  StoreReadRunner,
  type StoreReadWorkerSource,
} from './store-read-runner';
import { discoverT3CodeProjects } from './t3code-discovery';
import type { DiscoveryGitReads } from './tracked-projects';
import type {
  AdapterResult,
  DiscoveredRoot,
  DiscoveredSession,
  DiscoveryDiagnostic,
  DiscoveryEnvironment,
} from './types';

const MAX_SESSIONS_PER_CANDIDATE = 50;
const MAX_UNAVAILABLE_CANDIDATES = 25;

export interface ExternalProjectDiscoveryOptions {
  readonly ownDataRoots: readonly string[];
  readonly ownOpenCodeDataDirs: readonly string[];
  readonly ownOriginators: readonly string[];
  readonly excludeTemporaryRoots: boolean;
  readonly productName: string;
  readonly platform: PlatformOperatingSystem;
  readonly env: DiscoveryEnvironment;
  readonly git: DiscoveryGitReads;
  readonly storeWorker: StoreReadWorkerSource;
  readonly trackedProjects: (
    signal: AbortSignal,
  ) => Promise<ExistingWorkspaceIdentity[]>;
  readonly readLedger: (
    signal: AbortSignal,
  ) => Promise<ExternalProjectImportLedger>;
}

function normalizeDeps(
  git: DiscoveryGitReads,
  signal: AbortSignal,
): NormalizeDeps {
  return {
    realpath: (candidate) => realpath(candidate),
    isDirectory: async (candidate) => {
      try {
        return (await stat(candidate)).isDirectory();
      } catch {
        return false;
      }
    },
    gitTopLevel: (directory) => git.topLevel(directory, signal),
    gitCommonDir: (topLevel) => git.commonDir(topLevel, signal),
    findNestedRepositories,
  };
}

function historyChats(
  roots: readonly DiscoveredRoot[],
  excludedRoots: readonly string[],
): HistoryChat[] {
  const byId = new Map<string, DiscoveredSession>();
  for (const root of roots) {
    for (const session of root.sessions) {
      if (!session.native) continue;
      const existing = byId.get(session.id);
      if (!existing) {
        byId.set(session.id, session);
        continue;
      }
      const kept = preferredSession(existing, session);
      const other = kept === existing ? session : existing;
      byId.set(session.id, { ...kept, title: kept.title ?? other.title });
    }
  }
  const chats: HistoryChat[] = [];
  for (const session of byId.values()) {
    if (!session.title) continue;
    if (excludedRoots.some((root) => isPathInside(root, session.cwd))) continue;
    chats.push({
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      lastActivityAt: session.lastActivityAt ?? session.startedAt,
    });
  }
  return chats;
}

export async function discoverExternalProjects(
  options: ExternalProjectDiscoveryOptions,
  request: Pick<ScanParams, 'providers' | 'customRoots'>,
  signal: AbortSignal,
): Promise<ScanResult> {
  signal.throwIfAborted();
  const { env, productName } = options;
  const providers = new Set<ExternalProjectProvider>(
    request.providers && request.providers.length > 0
      ? request.providers
      : EXTERNAL_PROJECT_PROVIDERS,
  );
  const diagnostics: DiscoveryDiagnostic[] = [];
  const roots: DiscoveredRoot[] = [];
  const providersDetected: Record<ExternalProjectProvider, boolean> = {
    claude: false,
    codex: false,
    t3code: false,
    opencode: false,
  };

  const claudeDesktopDir = resolveClaudeDesktopDataDir(options.platform, env);
  const [excludedRoots, ownOpenCodeSessionIds] = await Promise.all([
    collectExcludedRoots({
      dataRoots: options.ownDataRoots,
      excludeTemporaryRoots: options.excludeTemporaryRoots,
    }),
    providers.has('opencode')
      ? collectOwnOpenCodeSessionIds({
          dataDirs: options.ownOpenCodeDataDirs,
          onTruncated: (skipped) =>
            diagnostics.push({
              source: 'opencode',
              message: `${skipped} OpenCode session ${skipped === 1 ? 'record' : 'records'} from this app ${skipped === 1 ? 'was' : 'were'} not read, so some chats it ran in OpenCode may be listed.`,
            }),
        })
      : Promise.resolve(new Set<string>()),
  ]);
  let scannedWholeHistory = EXTERNAL_PROJECT_PROVIDERS.every((provider) =>
    providers.has(provider),
  );
  const record = (
    provider: ExternalProjectProvider,
    result: AdapterResult,
  ): void => {
    roots.push(...result.roots);
    diagnostics.push(...result.diagnostics);
    providersDetected[provider] = result.detected;
  };
  const recordFailure = (
    provider: ExternalProjectProvider,
    label: string,
    error: unknown,
  ): void => {
    scannedWholeHistory = false;
    diagnostics.push({
      source: provider,
      message: `${label} projects could not be scanned: ${error instanceof Error ? error.message : String(error)}`,
    });
  };

  const adapters: Promise<void>[] = [];
  if (providers.has('claude')) {
    adapters.push(
      discoverClaudeProjects({
        desktopDataDir: claudeDesktopDir,
        excludedRoots,
        env,
      }).then(
        (result) => record('claude', result),
        (error: unknown) => recordFailure('claude', 'Claude', error),
      ),
    );
  }
  if (providers.has('codex')) {
    adapters.push(
      discoverCodexProjects({
        ownOriginators: options.ownOriginators,
        env,
      }).then(
        (result) => record('codex', result),
        (error: unknown) => recordFailure('codex', 'Codex', error),
      ),
    );
  }
  const storeRunner = new StoreReadRunner(options.storeWorker);
  try {
    let openCodeSessionSizes: Promise<ReadonlyMap<string, number>> =
      Promise.resolve(new Map<string, number>());
    if (providers.has('opencode')) {
      openCodeSessionSizes = discoverOpenCodeProjects({
        runner: storeRunner,
        excludedRoots,
        ownSessionIds: ownOpenCodeSessionIds,
        env,
        productName,
        signal,
      }).then(
        (result) => {
          record('opencode', result);
          return new Map(
            result.roots.flatMap((root) =>
              root.sessions.map((session): [string, number] => [
                session.id,
                session.sizeBytes,
              ]),
            ),
          );
        },
        (error: unknown) => {
          recordFailure('opencode', 'OpenCode', error);
          return new Map<string, number>();
        },
      );
      adapters.push(openCodeSessionSizes.then(() => undefined));
    }
    if (providers.has('t3code')) {
      adapters.push(
        openCodeSessionSizes
          .then((sizes) =>
            discoverT3CodeProjects({
              runner: storeRunner,
              openCodeSessionSizes: sizes,
              openCodeDbPath: resolveOpenCodeDatabasePath(env),
              env,
              windows: options.platform === 'win32',
              productName,
              signal,
            }),
          )
          .then(
            (result) => {
              record('t3code', result);
              const skipped = result.scratchThreadsSkipped;
              if (skipped > 0) {
                diagnostics.push({
                  source: 't3code',
                  message: `${skipped} "No project" ${skipped === 1 ? 'chat was' : 'chats were'} skipped.`,
                });
              }
            },
            (error: unknown) => recordFailure('t3code', 'T3 Code', error),
          ),
      );
    }
    await Promise.all(adapters);
  } finally {
    await storeRunner.close();
  }

  signal.throwIfAborted();

  for (const customRoot of request.customRoots ?? []) {
    if (!path.isAbsolute(customRoot)) continue;
    roots.push({
      provider: 'claude',
      surface: 'custom-folder',
      rootPath: customRoot,
      lastActivityAt: null,
      sessions: [],
    });
  }

  const [existingWorkspaces, ledger] = await Promise.all([
    options.trackedProjects(signal),
    options.readLedger(signal),
  ]);
  const home = await safeRealpath(homedir());
  const sessionScratchRoots = claudeDesktopDir
    ? [
        await safeRealpath(
          resolveClaudeDesktopCoworkSessionsDir(claudeDesktopDir),
        ),
      ]
    : [];

  const normalized = await normalizeDiscoveredRoots(
    roots,
    {
      excludedRoots,
      excludedExact: [home],
      existingWorkspaces,
      ledger,
      sessionScratchRoots,
      maxSessionsPerCandidate: MAX_SESSIONS_PER_CANDIDATE,
      maxUnavailableCandidates: MAX_UNAVAILABLE_CANDIDATES,
      maxNestedRepositoriesListed: 20,
    },
    normalizeDeps(options.git, signal),
  );
  signal.throwIfAborted();
  diagnostics.push(...normalized.diagnostics);

  const candidates = normalized.candidates.map((candidate) =>
    candidate.surfaces.every(
      (surface) =>
        surface === 'custom-folder' || surface === 'nested-repository',
    )
      ? { ...candidate, providers: [] }
      : candidate,
  );

  let headStateIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (headStateIndex < candidates.length) {
        const candidate = candidates[headStateIndex++];
        if (candidate.kind !== 'git') continue;
        const state = await readGitHeadState(candidate.rootPath, {
          signal,
        });
        if (state.headUnborn !== undefined)
          candidate.headUnborn = state.headUnborn;
      }
    }),
  );
  signal.throwIfAborted();

  return {
    scannedAt: new Date().toISOString(),
    candidates,
    sessions: candidates.map((candidate) => ({
      candidateId: candidate.id,
      sessions: collectSessionsForCandidate(
        normalized.nativeSessionIdsByCandidate.get(candidate.id) ?? [],
        roots,
      ),
    })),
    history: scannedWholeHistory ? historyChats(roots, excludedRoots) : null,
    diagnostics,
    providersDetected,
    customRootCandidates: await resolveCustomRootCandidates(
      request.customRoots ?? [],
      candidates,
    ),
  };
}

async function resolveCustomRootCandidates(
  customRoots: readonly string[],
  candidates: readonly ExternalProjectCandidate[],
): Promise<ScanResult['customRootCandidates']> {
  const picked = candidates.filter((candidate) =>
    candidate.surfaces.includes('custom-folder'),
  );
  const resolved: ScanResult['customRootCandidates'] = [];
  for (const customRoot of customRoots) {
    if (!path.isAbsolute(customRoot)) continue;
    const real = await safeRealpath(customRoot);
    let best: { readonly id: string; readonly depth: number } | null = null;
    for (const candidate of picked) {
      for (const root of [
        candidate.rootPath,
        ...candidate.linkedWorktreePaths,
      ]) {
        const holds = real === root || real.startsWith(`${root}${path.sep}`);
        if (holds && (best === null || root.length > best.depth))
          best = { id: candidate.id, depth: root.length };
      }
    }
    if (best !== null)
      resolved.push({ root: customRoot, candidateId: best.id });
  }
  return resolved;
}

function collectSessionsForCandidate(
  sessionIds: readonly string[],
  roots: DiscoveredRoot[],
): DiscoveredSession[] {
  const wanted = new Set(sessionIds);
  const byId = new Map<string, DiscoveredSession>();
  for (const root of roots) {
    for (const session of root.sessions) {
      if (!wanted.has(session.id)) continue;
      const existing = byId.get(session.id);
      byId.set(
        session.id,
        existing ? preferredSession(existing, session) : session,
      );
    }
  }
  return Array.from(byId.values());
}
