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

export const DAEMON_REPO_SHADOW_PLATFORMS: Readonly<
  Record<'darwin' | 'linux' | 'win32', boolean>
> = { darwin: true, linux: true, win32: true };

const { sendStrict: sendShadow } = createStrictRepositoryRoute(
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
    reason === 'baselineRead',
  );
  return reapedShadowKeys;
}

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
    (client, _authorityId, signal) =>
      client.query('core.workspace.homeEnvironment.discover', wireParams, {
        signal,
      }),
    false,
    requestSignal,
    answerDiscoveryCatalogFacts,
  );
}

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
    (client, _authorityId, signal) =>
      client.query('core.workspace.worktreeEnvironment.discover', wireParams, {
        signal,
      }),
    false,
    requestSignal,
    answerDiscoveryCatalogFacts,
  );
}

interface FileIndexPage {
  'core.workspace.baselineFileIndex.get': CoreWorkspaceBaselineFileIndexGetResult;
  'core.workspace.coworkFileIndex.get': CoreWorkspaceCoworkFileIndexGetResult;
}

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
  } catch {}
  if (!fresh && Date.now() - lastBaselineHintAt >= 60_000) {
    lastBaselineHintAt = Date.now();
    void reconcileRepoShadowsInDaemon('baselineRead').catch(() => undefined);
  }
  return path;
}
