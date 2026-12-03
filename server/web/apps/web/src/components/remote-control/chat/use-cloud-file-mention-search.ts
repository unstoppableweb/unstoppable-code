import { useGuestGate } from '@/components/guest-gate';
import {
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  cloudSandboxWorkspacePath,
  isCloudSandboxFileRootId,
} from '@canopy/protocol/cloud-session';
import type { FileMentionOption } from '@canopy/ui-rich/types';
import {
  getCloudWorkspaceFilesMutationRevision,
  listCloudWorkspaceFiles,
  subscribeCloudWorkspaceFilesMutations,
  workspaceFilesSurfaceEnabled,
  type CloudWorkspaceFile,
} from '@/lib/cloud-client/cloud-workspace-files';
import {
  SANDBOX_FILE_REFERENCE_KIND,
  WORKSPACE_FILE_REFERENCE_KIND,
  workspaceFileReferenceAbsolutePath,
} from '@/lib/cloud/workspace-file-reference';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';

export const CLOUD_FILE_MENTION_DEBOUNCE_MS = 180;
export const CLOUD_FILE_MENTION_SANDBOX_LIMIT = 50;
const CACHE_TTL_MS = 30_000;
type Search = (query: string) => Promise<FileMentionOption[]>;
interface SearchInput {
  readonly client: CanopyClient;
  readonly enabled: boolean;
  readonly workspaceLocalId: string | undefined;
  readonly worktreeLocalId: string | undefined;
  readonly chatId?: string;
}

/** Owns discovery and request lifetime; sandbox snapshots belong to the client. */
export class CloudFileMentionSearch {
  private root: { ids: readonly string[]; loadedAt: number } | undefined;
  private workspace:
    | { files: readonly CloudWorkspaceFile[]; loadedAt: number }
    | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private settle: ((options: FileMentionOption[]) => void) | undefined;
  /** Aborts the current search's reads when it is canceled or replaced. */
  private controller: AbortController | undefined;
  private request = 0;
  private active = false;

  constructor(
    private readonly input: SearchInput,
    readonly revision: number,
    private readonly workspaceFilesEnabled: boolean,
    private readonly webCore: WebCoreConnection | null = null,
  ) {}

  activate(): void {
    this.active = true;
  }
  dispose(): void {
    this.active = false;
    this.cancel();
  }
  private cancel(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.request += 1;
    this.controller?.abort();
    this.controller = undefined;
    this.settle?.([]);
    this.settle = undefined;
  }

  readonly search: Search = (query: string): Promise<FileMentionOption[]> => {
    this.cancel();
    const { workspaceLocalId, worktreeLocalId } = this.input;
    if (
      !this.active ||
      workspaceLocalId === undefined ||
      worktreeLocalId === undefined
    )
      return Promise.resolve([]);
    const request = this.request;
    const current = (): boolean => this.active && this.request === request;
    const controller = new AbortController();
    this.controller = controller;
    // Null when the workspace files source does not take part in the search.
    const workspaceOptions = async (): Promise<FileMentionOption[] | null> => {
      if (!this.workspaceFilesEnabled || !workspaceFilesSurfaceEnabled())
        return null;
      if (
        this.workspace === undefined ||
        Date.now() - this.workspace.loadedAt >= CACHE_TTL_MS
      ) {
        const result = await listCloudWorkspaceFiles({
          workspaceId: workspaceLocalId,
          signal: controller.signal,
          webCore: this.webCore,
        });
        if (!current()) return [];
        this.workspace = { files: result.items, loadedAt: Date.now() };
      }
      const needle = query.toLowerCase();
      return this.workspace.files
        .filter((file) => file.name.toLowerCase().includes(needle))
        .slice(0, 50)
        .map((file) => ({
          repoId: 'workspace-files',
          repoName: 'Workspace files',
          relativePath: file.name,
          filename: file.name,
          absolutePath: workspaceFileReferenceAbsolutePath(file.id),
          kind: WORKSPACE_FILE_REFERENCE_KIND,
        }));
    };
    const sandboxOptions = async (): Promise<FileMentionOption[]> => {
      // A failed index read rereads the roots once; a second failure rejects.
      let failure: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (
          this.root === undefined ||
          Date.now() - this.root.loadedAt >= CACHE_TTL_MS
        ) {
          const roots = await this.input.client.query('file.roots', {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
          });
          if (!current()) return [];
          // A repository worktree over the web core has one root per
          // checkout (CAN-6093 A2); a mention names the workspace path.
          const ids = roots
            .map((root) => root.fileRootLocalId)
            .filter(isCloudSandboxFileRootId);
          if (ids.length === 0) return [];
          this.root = { ids, loadedAt: Date.now() };
        }
        try {
          const indexes = await Promise.all(
            this.root.ids.map((fileRootLocalId) =>
              this.input.client.query('file.index', {
                projectId: workspaceLocalId,
                worktreeId: worktreeLocalId,
                fileRootLocalId,
                q: query,
                limit: CLOUD_FILE_MENTION_SANDBOX_LIMIT,
              }),
            ),
          );
          if (!current()) return [];
          return indexes
            .flatMap((index) =>
              index.paths.map((path) =>
                cloudSandboxWorkspacePath(index.fileRootLocalId, path),
              ),
            )
            .slice(0, CLOUD_FILE_MENTION_SANDBOX_LIMIT)
            .map((path) => ({
              repoId: 'sandbox',
              repoName: 'Workspace',
              relativePath: path,
              filename: path.split('/').at(-1) ?? path,
              absolutePath: path,
              kind: SANDBOX_FILE_REFERENCE_KIND,
            }));
        } catch (error) {
          if (!current()) return [];
          this.root = undefined;
          failure = error;
        }
      }
      throw failure;
    };
    return new Promise<FileMentionOption[]>((resolve, reject) => {
      this.settle = resolve;
      this.timer = setTimeout((): void => {
        this.timer = undefined;
        void Promise.allSettled([workspaceOptions(), sandboxOptions()]).then(
          (results): void => {
            if (!current()) return;
            this.settle = undefined;
            // The search fails only when every source taking part failed;
            // one that answered lists its matches.
            const participating = results.filter(
              (result) => result.status === 'rejected' || result.value !== null,
            );
            const failed = participating.find(
              (result): result is PromiseRejectedResult =>
                result.status === 'rejected',
            );
            if (
              failed !== undefined &&
              participating.every((result) => result.status === 'rejected')
            ) {
              reject(failed.reason);
              return;
            }
            resolve(
              participating.flatMap((result) =>
                result.status === 'fulfilled' ? (result.value ?? []) : [],
              ),
            );
          },
        );
      }, CLOUD_FILE_MENTION_DEBOUNCE_MS);
    });
  };
}

export function useCloudFileMentionSearch(
  input: SearchInput,
): Search | undefined {
  const { isGuest } = useGuestGate();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const { client, enabled, workspaceLocalId, worktreeLocalId, chatId } = input;
  const revision = useSyncExternalStore(
    subscribeCloudWorkspaceFilesMutations,
    (): number =>
      workspaceLocalId === undefined
        ? 0
        : getCloudWorkspaceFilesMutationRevision(workspaceLocalId),
    (): number => 0,
  );
  const search = useMemo(
    () =>
      new CloudFileMentionSearch(
        { client, enabled, workspaceLocalId, worktreeLocalId, chatId },
        revision,
        !isGuest,
        webCore,
      ),
    [
      webCore,
      client,
      enabled,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
      revision,
      isGuest,
    ],
  );
  useLayoutEffect(() => {
    search.activate();
    return (): void => search.dispose();
  }, [search]);
  return !enabled ||
    workspaceLocalId === undefined ||
    worktreeLocalId === undefined
    ? undefined
    : search.search;
}
