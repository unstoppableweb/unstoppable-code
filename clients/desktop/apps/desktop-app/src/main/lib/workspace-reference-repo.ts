import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  type ChatTabPluginSelections,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import type {
  CoreWorkspaceBaselineFileIndexGetResult,
  CoreWorkspaceCoworkFileIndexGetResult,
  CoreWorkspaceHomeEnvironmentDiscoverParams,
  CoreWorkspaceHomeEnvironmentDiscoverResult,
  CoreWorkspaceProjectFactsReadResult,
  CoreWorkspaceSettingsGetResult,
  CoreWorkspaceWorktreeEnvironmentDiscoverParams,
  CoreWorkspaceWorktreeEnvironmentDiscoverResult,
  WorkerGitRepoShadowEnsureResult,
  WorkerGitRepoShadowPurpose,
} from '@canopy/protocol/canopy-core';
import {
  createStrictRepositoryRoute,
  hostSelects,
} from './daemon-local-repository-route';
import {
  coreCheckoutWriteCaller,
  coreGitSessionOwner,
} from '../canopy-runtime/daemon-checkout-write-route';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import { getRepoRootFromWorktree } from './git';
import { getCoworkWorkspaceRootDir, getDataDir } from './paths';
import { getRepoShadowDir } from './repo-shadow';
import { sendToWindow, type SendableBrowserWindow } from './window-send';

export async function resolveWorkspaceReferenceRepoPath(
  configuredSourceRepoPath: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const resolvedRepoPath = await getRepoRootFromWorktree(
      configuredSourceRepoPath,
      signal ? { signal } : undefined,
    );
    return typeof resolvedRepoPath === 'string' && resolvedRepoPath.length > 0
      ? resolvedRepoPath
      : configuredSourceRepoPath;
  } catch {
    signal?.throwIfAborted();
    return configuredSourceRepoPath;
  }
}

/**
 * Electron main's client of the repository shadow single writer on
 * core-daemon (CAN-9912). Main names a recorded repository by its workspace
 * and repository ids only; the daemon resolves it from its own records and
 * owns every shadow write, lock, cache and cleanup. Nothing here falls back
 * to Git in process: an unavailable daemon fails the shadow request.
 */
export interface RepoShadowScope {
  readonly workspaceId: string;
  readonly repoId?: string;
}

/** Which hosts keep repository shadows on the daemon. All three (R6). */
export const DAEMON_REPO_SHADOW_PLATFORMS: Readonly<
  Record<'darwin' | 'linux' | 'win32', boolean>
> = { darwin: true, linux: true, win32: true };

// Main's existing core Git caller and session (CAN-10106): shadow sends add
// no daemon caller or connection, and stop when the app quits.
const { sendStrict: sendShadow, reset: resetShadowSession } =
  createStrictRepositoryRoute(
    'worktree_reads',
    () => hostSelects(DAEMON_REPO_SHADOW_PLATFORMS),
    {
      principalId: coreCheckoutWriteCaller.principalId,
      clientInstanceId: coreCheckoutWriteCaller.clientInstanceId,
      grants: coreCheckoutWriteCaller.grants,
    },
    undefined,
    coreGitSessionOwner.signal,
  );

/** A foreground shadow for Home discovery, the Home file index or health. */
export function ensureRepoShadowInDaemon(
  scope: RepoShadowScope,
  purpose: WorkerGitRepoShadowPurpose,
): Promise<WorkerGitRepoShadowEnsureResult> {
  return sendShadow(
    'worker.git.checkout.repoShadow.ensure',
    (client, authorityId, signal) =>
      client.instruction(
        'worker.git.checkout.repoShadow.ensure',
        { scope: { ...scope, authorityId }, purpose },
        { signal, execution: daemonGitRequestExecution('repository-read') },
      ),
  );
}

/** Reaps shadows no workspace records; returns the reaped shadow keys. */
export async function reconcileRepoShadowsInDaemon(
  reason: 'baselineRead' | 'workspaceDeleted',
): Promise<string[]> {
  const { reapedShadowKeys } = await sendShadow(
    'worker.git.checkout.repoShadow.reconcile',
    (client, _authorityId, signal) =>
      client.instruction(
        'worker.git.checkout.repoShadow.reconcile',
        { reason },
        { signal, execution: daemonGitRequestExecution('repository-read') },
      ),
    // A baseline read's hint is best effort and leaves daemon health alone.
    reason === 'baselineRead',
  );
  return reapedShadowKeys;
}

/**
 * `workspace:read-settings-data` (CAN-9912): the daemon composes it from its
 * own records and its reference repository status. Nothing is read here.
 */
export function readWorkspaceSettingsInDaemon(
  workspaceId: string,
  worktreeId?: string,
): Promise<CoreWorkspaceSettingsGetResult> {
  return sendShadow(
    'core.workspace.settings.get',
    (client, _authorityId, signal) =>
      client.query(
        'core.workspace.settings.get',
        { workspaceId, ...(worktreeId !== undefined && { worktreeId }) },
        { signal },
      ),
  );
}

/**
 * `remote-control:computer-project-facts` (CAN-9912): the daemon reads each
 * project's cloud binding and credential-free repository origins from its own
 * W5 manifests and Git host. Nothing is read in Electron main.
 */
export function readLocalProjectFactsInDaemon(
  workspaceIds: readonly string[],
  requestSignal?: AbortSignal,
): Promise<CoreWorkspaceProjectFactsReadResult> {
  return sendShadow(
    'core.workspace.projectFacts.read',
    (client, _authorityId, signal) =>
      client.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [...workspaceIds] },
        { signal },
      ),
    false,
    requestSignal,
  );
}

function toWireDiscoveryPluginSelections(
  selections: ChatTabPluginSelections | undefined,
): CoreWorkspaceHomeEnvironmentDiscoverParams['pluginSelections'] {
  if (!selections) return undefined;
  return {
    collectionIds: [...(selections.collectionIds ?? [])],
    ...(selections.bundleIds ? { bundleIds: [...selections.bundleIds] } : {}),
    skillRefs: [...(selections.skillRefs ?? [])],
    pluginRefs: [...(selections.pluginRefs ?? [])],
    ...(selections.mcpServerRefs
      ? { mcpServerRefs: [...selections.mcpServerRefs] }
      : {}),
    ...(selections.mcpHttpAuthPreferences
      ? { mcpHttpAuthPreferences: [...selections.mcpHttpAuthPreferences] }
      : {}),
    ...(selections.unresolvedCapabilities
      ? { unresolvedCapabilities: [...selections.unresolvedCapabilities] }
      : {}),
  };
}

/**
 * Discovery reads a chat's plugin selection layers through main's answer to
 * the daemon's `owner.catalog.mainFacts` (CAN-9911). Register that answer and
 * open the owner subscription that delivers it before the first discovery,
 * which can precede any catalog route call; without them the daemon refuses
 * every selection read. A subscription that can't open fails nothing here:
 * the daemon then refuses the selection read itself, and its own answer
 * (including any other refusal) reaches the caller unchanged.
 */
async function answerDiscoveryCatalogFacts(): Promise<void> {
  const [
    { registerDaemonCatalogOwnerHandler },
    { ensureDaemonPipelineOwnerSettlement },
  ] = await Promise.all([
    import('./daemon-catalog-selection-route'),
    import('../pipelines/daemon-pipeline-owner'),
  ]);
  registerDaemonCatalogOwnerHandler();
  await ensureDaemonPipelineOwnerSettlement().catch(() => undefined);
}

/**
 * `home:discover-environment` (CAN-9912): core-daemon resolves the target
 * working directory, owns the 5-minute TTL cache, ensures baseline shadows
 * when needed, and runs Claude/Codex provider discovery. Nothing spawns in
 * Electron main.
 */
export function discoverHomeEnvironmentInDaemon(
  params: {
    readonly workspaceId: string;
    readonly target: CoreWorkspaceHomeEnvironmentDiscoverParams['target'];
    readonly providerType?: 'claude' | 'codex';
    readonly pluginSelections?: ChatTabPluginSelections;
    readonly force?: boolean;
  },
  requestSignal?: AbortSignal,
): Promise<CoreWorkspaceHomeEnvironmentDiscoverResult> {
  const wirePluginSelections = toWireDiscoveryPluginSelections(
    params.pluginSelections,
  );
  const wireParams: CoreWorkspaceHomeEnvironmentDiscoverParams = {
    workspaceId: params.workspaceId,
    target: params.target,
    ...(params.providerType !== undefined && {
      providerType: params.providerType,
    }),
    ...(wirePluginSelections !== undefined && {
      pluginSelections: wirePluginSelections,
    }),
    ...(params.force !== undefined && { force: params.force }),
  };
  return sendShadow(
    'core.workspace.homeEnvironment.discover',
    // After sendStrict's abort, selection and latch guards.
    async (client, _authorityId, signal) => {
      await answerDiscoveryCatalogFacts();
      return client.query(
        'core.workspace.homeEnvironment.discover',
        wireParams,
        {
          signal,
        },
      );
    },
    false,
    requestSignal,
  );
}

/**
 * `worktree:discover` and `runProviderDiscovery` (CAN-9912): core-daemon
 * resolves the worktree/Bot/App Advisor scope and runs Claude/Codex/Ollama
 * provider discovery; it writes nothing. The caller records a worktree-level
 * result in the worktree's discovery sidecar. Nothing spawns in Electron main.
 */
export function discoverWorktreeEnvironmentInDaemon(
  params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId?: string;
    readonly providerType?: 'claude' | 'codex' | 'ollama';
    readonly selectedRepoId?: string;
    readonly pluginSelections?: ChatTabPluginSelections;
  },
  requestSignal?: AbortSignal,
): Promise<CoreWorkspaceWorktreeEnvironmentDiscoverResult> {
  const wirePluginSelections = toWireDiscoveryPluginSelections(
    params.pluginSelections,
  );
  const wireParams: CoreWorkspaceWorktreeEnvironmentDiscoverParams = {
    workspaceId: params.workspaceId,
    worktreeId: params.worktreeId,
    ...(params.chatId !== undefined && { chatId: params.chatId }),
    ...(params.providerType !== undefined && {
      providerType: params.providerType,
    }),
    ...(params.selectedRepoId !== undefined && {
      selectedRepoId: params.selectedRepoId,
    }),
    ...(wirePluginSelections !== undefined && {
      pluginSelections: wirePluginSelections,
    }),
  };
  return sendShadow(
    'core.workspace.worktreeEnvironment.discover',
    // After sendStrict's abort, selection and latch guards.
    async (client, _authorityId, signal) => {
      await answerDiscoveryCatalogFacts();
      return client.query(
        'core.workspace.worktreeEnvironment.discover',
        wireParams,
        {
          signal,
        },
      );
    },
    false,
    requestSignal,
  );
}

interface FileIndexPage {
  'core.workspace.baselineFileIndex.get': CoreWorkspaceBaselineFileIndexGetResult;
  'core.workspace.coworkFileIndex.get': CoreWorkspaceCoworkFileIndexGetResult;
}

/** Reads a Home file index to its last page, joining each repo's files. */
async function readFileIndexPages<Operation extends keyof FileIndexPage>(
  operation: Operation,
  params: { workspaceId: string; repoId?: string; force?: boolean },
): Promise<Pick<FileIndexPage[Operation], 'repos'>> {
  const read = (
    pageParams: typeof params & { cursor?: string },
  ): Promise<FileIndexPage[Operation]> =>
    sendShadow(operation, (client, _authorityId, signal) =>
      client.query(operation, pageParams as never, { signal }),
    ) as Promise<FileIndexPage[Operation]>;
  let page = await read(params);
  const { repos } = page;
  while (page.nextCursor !== null) {
    page = await read({
      workspaceId: params.workspaceId,
      cursor: page.nextCursor,
    });
    page.repos.forEach((repo, index) =>
      repos[index]?.files.push(...repo.files),
    );
  }
  return { repos };
}

/** Home's baseline file index (CAN-9912 G3): main only joins the pages. */
export function readBaselineFileIndexInDaemon(
  workspaceId: string,
  repoId: string | undefined,
  force: boolean,
): Promise<Pick<CoreWorkspaceBaselineFileIndexGetResult, 'repos'>> {
  return readFileIndexPages('core.workspace.baselineFileIndex.get', {
    workspaceId,
    ...(repoId !== undefined && { repoId }),
    ...(force && { force }),
  });
}

/**
 * Home's Cowork file index (CAN-9912, Ruling 08:25): the daemon walks the
 * folder; main joins the pages and keeps its own spelling of the data root
 * for the managed folder. Nothing is walked here.
 */
export async function readCoworkFileIndexInDaemon(
  workspaceId: string,
): Promise<Pick<CoreWorkspaceCoworkFileIndexGetResult, 'repos'>> {
  const { repos } = await readFileIndexPages(
    'core.workspace.coworkFileIndex.get',
    { workspaceId },
  );
  const [repo] = repos;
  const from = repo.absolutePath;
  const folder = getCoworkWorkspaceRootDir(workspaceId);
  const dataRoot = getDataDir();
  // Only the same managed folder under the daemon's realpath of the root.
  if (
    from !== folder &&
    folder.startsWith(dataRoot) &&
    from.endsWith(folder.slice(dataRoot.length))
  ) {
    repo.absolutePath = folder;
    for (const file of repo.files)
      file.absolutePath = folder + file.absolutePath.slice(from.length);
  }
  return { repos };
}

/** A reference repository refresh on the daemon's status owner; a warning forces one. */
export async function refreshReferenceRepoInDaemon(
  workspaceId: string,
  force: boolean,
  advisory = false,
): Promise<void> {
  await sendShadow(
    'core.workspace.referenceRepo.refresh',
    (client, _authorityId, signal) =>
      client.instruction(
        'core.workspace.referenceRepo.refresh',
        { workspaceId, force },
        { signal },
      ),
    advisory,
  );
}

/** Main's own refresh hints (source changes applied): best effort. */
export function requestRefresh(workspaceId: string, force = false): void {
  void refreshReferenceRepoInDaemon(workspaceId, force, true).catch(
    () => undefined,
  );
}

let tracked:
  | { workspaceIds: string[]; preserveWorkspaceIds: string[] }
  | undefined;

function sendTracked(): void {
  const params = tracked;
  if (!params) return;
  void sendShadow(
    'core.workspace.referenceRepo.tracked.sync',
    (client, _authorityId, signal) =>
      client.instruction('core.workspace.referenceRepo.tracked.sync', params, {
        signal,
      }),
    true,
  ).catch(() => undefined);
}

/** The sidebar's multi-repo projects with a source, by id only: the daemon resolves each. */
export function syncTrackedWorkspaces(
  items: SidebarItem[],
  preserveWorkspaceIds: ReadonlySet<string> = new Set(),
): void {
  tracked = {
    workspaceIds: items
      .filter(
        (item) => item.type === 'multi-repo' && Boolean(item.sourceRepoPath),
      )
      .map((item) => item.id),
    preserveWorkspaceIds: [...preserveWorkspaceIds],
  };
  sendTracked();
}

/**
 * Forwards the daemon owner's status events to the window, as the in-process
 * poller sent them, and reopens a lost stream. A reopened stream resends the
 * tracked ids: a restarted daemon starts with none.
 */
export function startReferenceRepoStatusEvents(
  getWindow: () => SendableBrowserWindow | null,
): () => void {
  let stopped = false;
  let endCurrent: (() => void) | undefined;
  const retry = (): void => {
    if (!stopped && !coreGitSessionOwner.signal.aborted)
      setTimeout(open, 5_000).unref();
  };
  const open = (): void => {
    void sendShadow(
      'core.workspace.referenceRepo.status.events',
      async (client, _authorityId, signal) => {
        const opened: { handle?: { close(): void } } = {};
        let ended = false;
        const end = (): void => {
          if (ended) return;
          ended = true;
          client.signal.removeEventListener('abort', end);
          opened.handle?.close();
          retry();
        };
        const handle = await client.openStream(
          'core.workspace.referenceRepo.status.events',
          {},
          {
            signal,
            onFrame: (frame) => {
              if (frame.kind === 'end') return end();
              sendToWindow(
                getWindow(),
                IPC_CHANNELS.workspaceReferenceRepoStatusEvent,
                frame.item,
              );
            },
          },
        );
        if (ended || stopped) return handle.close();
        opened.handle = handle;
        endCurrent = end;
        if (client.signal.aborted) return end();
        client.signal.addEventListener('abort', end, { once: true });
        sendTracked();
      },
      true,
    ).catch(retry);
  };
  open();
  return (): void => {
    stopped = true;
    endCurrent?.();
  };
}

let lastBaselineHintAt = 0;

/**
 * The baseline checkout for config, script and manifest reads, read-only: a
 * completed shadow, else the repository itself. It never waits on the
 * network. Stale or missing shadows of recorded sources are refreshed by the
 * daemon in the background; a path never names what the daemon refreshes.
 */
export async function getBaselineReadPath(
  sourceRepoPath: string,
): Promise<string> {
  const repoRoot = await resolveWorkspaceReferenceRepoPath(sourceRepoPath);
  const dir = getRepoShadowDir(repoRoot);
  let fresh = false;
  let path = repoRoot;
  try {
    const meta: unknown = JSON.parse(
      await readFile(join(dir, 'meta.json'), 'utf8'),
    );
    if (
      typeof meta === 'object' &&
      meta !== null &&
      Reflect.get(meta, 'version') === 1 &&
      Reflect.get(meta, 'repoPath') === repoRoot
    ) {
      const syncedAt = Date.parse(String(Reflect.get(meta, 'lastSyncAt')));
      if (Number.isFinite(syncedAt) && syncedAt > 0) {
        path = join(dir, 'checkout');
        fresh = Date.now() - syncedAt < 15 * 60_000;
      }
    }
  } catch {
    // No completed shadow yet: read the repository itself.
  }
  if (!fresh && Date.now() - lastBaselineHintAt >= 60_000) {
    lastBaselineHintAt = Date.now();
    void reconcileRepoShadowsInDaemon('baselineRead').catch(() => undefined);
  }
  return path;
}

/** Tests only: abort and reset the shared main-process session owner. */
export function resetRepoShadowSessionForTests(): void {
  resetShadowSession();
  lastBaselineHintAt = 0;
  tracked = undefined;
}
