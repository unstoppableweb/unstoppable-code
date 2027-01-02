import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { FileReadRefusedError } from '@canopy/app-core/client';
import type { SubmitBrowserRemoteControlCommandResponse } from '@canopy/protocol/remote-control/shell';
import { fileTreeCacheKey } from '@/components/remote-control/remote-control-file-tree-helpers';
import type {
  RemoteControlFileRootEntity,
  RemoteControlFileTreeNode,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import type { DirectSettlement } from './direct-command-settlements';

export type FilesAnswer = SubmitBrowserRemoteControlCommandResponse & {
  readonly fileDirectoryDiscarded?: boolean;
};

export type FilesOnlyRoots = Readonly<
  Record<string, RemoteControlFileRootEntity[]>
>;

export interface DirectFiles {
  readonly request: (request: {
    readonly type: string;
    readonly target?: Record<string, string | undefined>;
    readonly payload: unknown;
  }) => Promise<FilesAnswer> | null;
  readonly project: (
    shell: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  readonly roots: FilesOnlyRoots | undefined;
  readonly rootsFailed: boolean;
  readonly retryRoots: () => void;
}

interface FilesState {
  readonly child: CanopyClient;
  readonly epoch: number;
  readonly roots: FilesOnlyRoots;
  readonly byScope: Readonly<
    Record<string, Record<string, RemoteControlFileTreeNode[]>>
  >;
  readonly loading: Readonly<Record<string, true>>;
  readonly failed: Readonly<
    Record<string, { projectId: string; worktreeId: string }>
  >;
}

function textOf(
  record: Record<string, string | undefined> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function payloadText(payload: unknown, key: string): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value: unknown = Reflect.get(payload, key);
  return typeof value === 'string' ? value : undefined;
}

const answered = (
  ok: boolean,
  commandId: string = crypto.randomUUID(),
): SubmitBrowserRemoteControlCommandResponse => ({
  commandId,
  queuedWhileReconnecting: false,
  ok,
  ...(ok ? {} : { errorCode: 'FILE_OPERATION_FAILED' }),
});

const discarded = (commandId?: string): FilesAnswer => ({
  ...answered(true, commandId),
  fileDirectoryDiscarded: true,
});

type RootsRead = 'listed' | 'failed' | 'discarded';

const ROOTS_DEADLINE_MS = 30_000;

function byRootsDeadline<T>(read: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout((): void => {
      reject(new Error("The computer didn't list this worktree's files."));
    }, ROOTS_DEADLINE_MS);
    read.then(
      (value): void => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown): void => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function useDirectFiles({
  child,
  open,
  filesOnly,
  epoch,
  settle,
}: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly filesOnly: boolean;
  readonly epoch: number;
  readonly settle: (
    owner: CanopyClient,
    ownerEpoch: number,
    commandId: string,
    settlement: DirectSettlement,
  ) => void;
}): DirectFiles {
  const [state, setState] = useState<FilesState | null>(null);
  const live = open && child !== null;
  const current =
    live && state?.child === child && state.epoch === epoch ? state : null;
  const liveRef = useRef<{ child: CanopyClient; epoch: number } | null>(null);
  useLayoutEffect(() => {
    liveRef.current = live ? { child, epoch } : null;
  });
  const sequenceRef = useRef(0);
  const latestRef = useRef(new Map<string, number>());
  const begin = useCallback((key: string): (() => boolean) => {
    sequenceRef.current += 1;
    const sequence = sequenceRef.current;
    latestRef.current.set(key, sequence);
    return (): boolean => latestRef.current.get(key) === sequence;
  }, []);

  const update = useCallback(
    (
      owner: CanopyClient,
      ownerEpoch: number,
      change: (previous: FilesState) => FilesState,
    ): void =>
      setState((previous) => {
        const now = liveRef.current;
        if (now?.child !== owner || now.epoch !== ownerEpoch) return previous;
        return change(
          previous?.child === owner && previous.epoch === ownerEpoch
            ? previous
            : {
                child: owner,
                epoch: ownerEpoch,
                roots: {},
                byScope: {},
                loading: {},
                failed: {},
              },
        );
      }),
    [],
  );

  const readRoots = useCallback(
    (
      owner: CanopyClient,
      projectId: string,
      worktreeId: string,
    ): Promise<RootsRead> => {
      const key = `${projectId}/${worktreeId}`;
      const latest = begin(`roots:${key}`);
      update(owner, epoch, (previous) => ({
        ...previous,
        loading: { ...previous.loading, [key]: true },
      }));
      const done = (loading: FilesState['loading']): FilesState['loading'] =>
        Object.fromEntries(
          Object.entries(loading).filter(([loadingKey]) => loadingKey !== key),
        );
      return byRootsDeadline(
        owner.query('file.roots', { projectId, worktreeId }),
      ).then(
        (roots) => {
          if (!latest()) return 'discarded';
          update(owner, epoch, (previous) => ({
            ...previous,
            roots: {
              ...previous.roots,
              [key]: roots.map((root) => ({
                localId: root.fileRootLocalId,
                workspaceLocalId: projectId,
                worktreeLocalId: worktreeId,
                fileRootLocalId: root.fileRootLocalId,
                label: root.label,
                ...(root.rootKind === undefined
                  ? {}
                  : { rootKind: root.rootKind }),
                absolutePath: root.absolutePath,
              })),
            },
            loading: done(previous.loading),
            failed: Object.fromEntries(
              Object.entries(previous.failed).filter(
                ([failedKey]) => failedKey !== key,
              ),
            ),
          }));
          return 'listed';
        },
        (error: unknown) => {
          if (!latest()) return 'discarded';
          update(owner, epoch, (previous) => ({
            ...previous,
            roots:
              error instanceof FileReadRefusedError
                ? { ...previous.roots, [key]: [] }
                : previous.roots,
            loading: done(previous.loading),
            failed: { ...previous.failed, [key]: { projectId, worktreeId } },
          }));
          return 'failed';
        },
      );
    },
    [begin, epoch, update],
  );

  const request = useCallback(
    (request: {
      readonly type: string;
      readonly target?: Record<string, string | undefined>;
      readonly payload: unknown;
    }): Promise<FilesAnswer> | null => {
      if (!live) return null;
      const owner = child;
      if (request.type === 'portal.state.request') {
        const scope = payloadText(request.payload, 'scope');
        if (scope !== 'files' && !filesOnly) return null;
        const commandId = crypto.randomUUID();
        if (scope === 'files') {
          const projectId = textOf(request.target, 'workspaceLocalId');
          const worktreeId = textOf(request.target, 'worktreeLocalId');
          if (projectId === undefined || worktreeId === undefined)
            return Promise.resolve(answered(false));
          return readRoots(owner, projectId, worktreeId).then(
            (read): FilesAnswer => {
              settle(owner, epoch, commandId, { ok: true });
              return read === 'discarded'
                ? discarded(commandId)
                : answered(read === 'listed', commandId);
            },
          );
        }
        settle(owner, epoch, commandId, { ok: true });
        return Promise.resolve(answered(true, commandId));
      }
      if (request.type !== 'portal.file.directory') return null;
      const projectId = payloadText(request.payload, 'projectId');
      const worktreeId = payloadText(request.payload, 'worktreeId');
      const repoId = payloadText(request.payload, 'repoId');
      const relativeDir = payloadText(request.payload, 'relativeDir');
      if (
        projectId === undefined ||
        worktreeId === undefined ||
        repoId === undefined ||
        relativeDir === undefined
      )
        return Promise.resolve(answered(false));
      const cacheKey = fileTreeCacheKey(repoId, relativeDir);
      const scopeKey = JSON.stringify([projectId, worktreeId]);
      const latest = begin(`tree:${scopeKey}:${cacheKey}`);
      return owner
        .query('file.directory', {
          projectId,
          worktreeId,
          repoId,
          relativeDir,
        })
        .then(
          (listing) => {
            if (!latest()) return discarded();
            const nodes = listing.entries.map(
              (entry): RemoteControlFileTreeNode => ({
                name: entry.name,
                isDir: entry.type === 'directory',
                relativePath: entry.path,
              }),
            );
            update(owner, epoch, (previous) => ({
              ...previous,
              byScope: {
                ...previous.byScope,
                [scopeKey]: {
                  ...previous.byScope[scopeKey],
                  [cacheKey]: nodes,
                },
              },
            }));
            return answered(true);
          },
          () => (latest() ? answered(false) : discarded()),
        );
    },
    [live, child, filesOnly, epoch, readRoots, update, begin, settle],
  );

  const project = useCallback(
    (
      shell: RemoteControlSessionShellState | null,
    ): RemoteControlSessionShellState | null =>
      shell === null || current === null
        ? shell
        : {
            ...shell,
            fileRoots: Object.values(current.roots).flat(),
            fileRootsLoading: current.loading,
            fileRootsFailed: Object.fromEntries(
              Object.keys(current.failed).map((key): [string, true] => [
                key,
                true,
              ]),
            ),
            fileTreeByScope: current.byScope,
          },
    [current],
  );

  const roots = current?.roots;
  const failed = current?.failed;
  const rootsFailed = failed !== undefined && Object.keys(failed).length > 0;
  const retryRoots = useCallback((): void => {
    if (failed === undefined || child === null || !live) return;
    for (const { projectId, worktreeId } of Object.values(failed))
      void readRoots(child, projectId, worktreeId);
  }, [failed, child, live, readRoots]);

  return useMemo(
    () => ({ request, project, roots, rootsFailed, retryRoots }),
    [request, project, roots, rootsFailed, retryRoots],
  );
}
