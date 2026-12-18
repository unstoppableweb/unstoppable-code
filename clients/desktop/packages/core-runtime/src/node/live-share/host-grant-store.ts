import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  LiveShareHostGrantsFileSchema,
  type LiveShareHostGrantsFile,
  type LiveShareHostScope,
  type LiveShareHostShare,
  type LiveShareHostSharePutParams,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { LIVE_SHARE_HOST_MAX_VIEWERS } from '@canopy/protocol/live-share';
import { CanopyOperationError } from '../../runtime/errors';

/**
 * The host's own list of the live shares it serves (CAN-10120, D3): the
 * core-owned `live_share_host_grants` namespace, one JSON file under the
 * data root, written only by this store and serialized in process.
 *
 * A viewer is admitted only when a share on this list names its grant.
 * The first account the relay attests for a grant is pinned to it, so a
 * grant that later arrives under another account is refused even if the
 * relay would route it (defense in depth; the web binds a grant to one
 * account). Removing a viewer drops its pin. A damaged or newer file fails
 * closed: nothing is admitted and nothing is overwritten.
 */

export const LIVE_SHARE_HOST_GRANTS_FILE = join(
  'live-share',
  'host-grants.json',
);

type HostGrantsFile = LiveShareHostGrantsFile;

export interface LiveShareHostGrantStoreIo {
  read(this: void, path: string): Promise<string | null>;
  write(this: void, path: string, contents: string): Promise<void>;
}

/** Reads, and atomic 0600 writes, for the live-share host's JSON files. */
export const liveShareFileIo: LiveShareHostGrantStoreIo = {
  read: async (path) => {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      // Structural: a Node error from another realm is no `Error` instance.
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return null;
      throw error;
    }
  },
  write: async (path, contents) => {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(contents, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  },
};

function storeUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
    message: "This computer's live share list can't be read.",
    retry: { kind: 'never' },
  });
}

export function liveShareNotAdmitted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
    message: 'You no longer have access to this share.',
    retry: { kind: 'never' },
  });
}

export interface LiveShareHostGrantStore {
  get(
    projectId: string,
    entryId: string,
  ): Promise<{ share: LiveShareHostShare | null; admittedViewerIds: string[] }>;
  list(): Promise<readonly LiveShareHostShare[]>;
  putShare(params: LiveShareHostSharePutParams): Promise<LiveShareHostShare>;
  removeShare(shareId: string): Promise<boolean>;
  putViewer(
    shareId: string,
    viewerId: string,
    label?: string,
  ): Promise<LiveShareHostShare>;
  removeViewer(shareId: string, viewerId: string): Promise<boolean>;
  /** The scope a viewer may watch, or a `notAdmitted` refusal. */
  admit(viewer: LiveShareViewerIdentity): Promise<LiveShareHostScope>;
  /**
   * The grants on this entry's share now, with the email the owner entered
   * for each (CAN-10119); empty when the entry isn't shared.
   */
  viewers(
    projectId: string,
    entryId: string,
  ): Promise<ReadonlyMap<string, string | null>>;
}

export function createLiveShareHostGrantStore(options: {
  readonly dataRoot: string;
  readonly now?: () => Date;
  readonly io?: LiveShareHostGrantStoreIo;
}): LiveShareHostGrantStore {
  const path = join(options.dataRoot, LIVE_SHARE_HOST_GRANTS_FILE);
  const io = options.io ?? liveShareFileIo;
  const now = options.now ?? ((): Date => new Date());
  let tail: Promise<unknown> = Promise.resolve();
  /**
   * The file as last read or written. This store is the file's only writer,
   * so admission, which runs on every viewer read, needs no disk read.
   */
  let cached: HostGrantsFile | null = null;

  const serialized = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const load = async (): Promise<HostGrantsFile> => {
    if (cached !== null) return cached;
    let raw: string | null;
    try {
      raw = await io.read(path);
    } catch {
      throw storeUnavailable();
    }
    if (raw === null) return { version: 1, shares: [], pins: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw storeUnavailable();
    }
    const file = LiveShareHostGrantsFileSchema.safeParse(parsed);
    if (!file.success) throw storeUnavailable();
    cached = file.data;
    return file.data;
  };

  const save = async (file: HostGrantsFile): Promise<void> => {
    try {
      await io.write(path, `${JSON.stringify(file, null, 2)}\n`);
    } catch {
      // What is on disk is unknown now: read it again next time.
      cached = null;
      throw storeUnavailable();
    }
    cached = file;
  };

  /**
   * Writes that can take access away (a removal, or a share replacing
   * another), queued or in progress. While any is, admission waits its turn
   * instead of reading the cache, so a revoke holds from the moment it's
   * asked for.
   */
  let revoking = 0;
  const revocation = <T>(write: () => Promise<T>): Promise<T> => {
    revoking += 1;
    return write().finally(() => {
      revoking -= 1;
    });
  };

  const mutate = <T>(
    change: (file: HostGrantsFile) => { file: HostGrantsFile | null; value: T },
  ): Promise<T> =>
    serialized(async () => {
      const { file, value } = change(await load());
      if (file !== null) await save(file);
      return value;
    });

  return {
    get: (projectId, entryId) =>
      serialized(async () => {
        const file = await load();
        const share =
          file.shares.find(
            (entry) =>
              entry.projectId === projectId && entry.entryId === entryId,
          ) ?? null;
        return {
          share,
          admittedViewerIds: (share?.viewerIds ?? []).filter(
            (viewerId) => file.pins[viewerId] !== undefined,
          ),
        };
      }),
    list: () => serialized(async () => (await load()).shares),
    putShare: (params) =>
      revocation(() =>
        mutate((file) => {
          const existing = file.shares.find(
            (share) =>
              share.projectId === params.projectId &&
              share.entryId === params.entryId,
          );
          if (existing && existing.shareId === params.shareId) {
            const updated = { ...existing, title: params.title };
            return {
              file: {
                ...file,
                shares: file.shares.map((share) =>
                  share === existing ? updated : share,
                ),
              },
              value: updated,
            };
          }
          // A new share for the entry (the old one ended on the web): its
          // grants and pins go with it, as do those of any share this one
          // replaces under the same id.
          const dropped = new Set(
            file.shares
              .filter(
                (share) =>
                  share === existing || share.shareId === params.shareId,
              )
              .flatMap((share) => share.viewerIds),
          );
          const created: LiveShareHostShare = {
            shareId: params.shareId,
            kind: params.kind,
            projectId: params.projectId,
            entryId: params.entryId,
            title: params.title,
            viewerIds: [],
            ownerAccountId: params.ownerAccountId,
            createdAt: now().toISOString(),
          };
          return {
            file: {
              ...file,
              shares: [
                ...file.shares.filter(
                  (share) =>
                    share !== existing && share.shareId !== params.shareId,
                ),
                created,
              ],
              pins: Object.fromEntries(
                Object.entries(file.pins).filter(
                  ([grantId]) => !dropped.has(grantId),
                ),
              ),
            },
            value: created,
          };
        }),
      ),
    removeShare: (shareId) =>
      revocation(() =>
        mutate((file) => {
          const share = file.shares.find((entry) => entry.shareId === shareId);
          if (!share) return { file: null, value: false };
          const dropped = new Set(share.viewerIds);
          return {
            file: {
              ...file,
              shares: file.shares.filter((entry) => entry !== share),
              pins: Object.fromEntries(
                Object.entries(file.pins).filter(
                  ([grantId]) => !dropped.has(grantId),
                ),
              ),
            },
            value: true,
          };
        }),
      ),
    putViewer: (shareId, viewerId, label) =>
      mutate((file) => {
        const share = file.shares.find((entry) => entry.shareId === shareId);
        if (!share)
          throw new CanopyOperationError({
            kind: 'not_found',
            message: 'This share is not on this computer.',
            retry: { kind: 'never' },
          });
        const labelled = (entry: LiveShareHostShare): LiveShareHostShare =>
          label === undefined || entry.viewerLabels?.[viewerId] === label
            ? entry
            : {
                ...entry,
                viewerLabels: { ...entry.viewerLabels, [viewerId]: label },
              };
        if (share.viewerIds.includes(viewerId)) {
          const updated = labelled(share);
          if (updated === share) return { file: null, value: share };
          return {
            file: {
              ...file,
              shares: file.shares.map((entry) =>
                entry === share ? updated : entry,
              ),
            },
            value: updated,
          };
        }
        if (share.viewerIds.length >= LIVE_SHARE_HOST_MAX_VIEWERS)
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: LIVE_SHARE_HOST_ERROR_CODES.viewerLimit,
            message: `A share can have at most ${LIVE_SHARE_HOST_MAX_VIEWERS} people.`,
            retry: { kind: 'never' },
          });
        const updated = labelled({
          ...share,
          viewerIds: [...share.viewerIds, viewerId],
        });
        return {
          file: {
            ...file,
            shares: file.shares.map((entry) =>
              entry === share ? updated : entry,
            ),
          },
          value: updated,
        };
      }),
    removeViewer: (shareId, viewerId) =>
      revocation(() =>
        mutate((file) => {
          const share = file.shares.find((entry) => entry.shareId === shareId);
          if (!share || !share.viewerIds.includes(viewerId))
            return { file: null, value: false };
          const updated: LiveShareHostShare = {
            ...share,
            viewerIds: share.viewerIds.filter((id) => id !== viewerId),
            ...(share.viewerLabels !== undefined && {
              viewerLabels: Object.fromEntries(
                Object.entries(share.viewerLabels).filter(
                  ([id]) => id !== viewerId,
                ),
              ),
            }),
          };
          const pins = { ...file.pins };
          delete pins[viewerId];
          return {
            file: {
              ...file,
              shares: file.shares.map((entry) =>
                entry === share ? updated : entry,
              ),
              pins,
            },
            value: true,
          };
        }),
      ),
    viewers: (projectId, entryId) =>
      serialized(async () => {
        const share = (await load()).shares.find(
          (entry) => entry.projectId === projectId && entry.entryId === entryId,
        );
        return new Map(
          (share?.viewerIds ?? []).map((viewerId) => [
            viewerId,
            share?.viewerLabels?.[viewerId] ?? null,
          ]),
        );
      }),
    admit: (viewer) => {
      // A viewer already pinned is decided from the state last written,
      // without waiting behind writes: admission runs on every viewer read.
      // Anything else (a first pin, a refusal) waits its turn.
      const known =
        cached === null || revoking > 0 ? null : pinnedScope(cached, viewer);
      if (known !== null) return Promise.resolve(known);
      return mutate((file) => {
        const share = file.shares.find((entry) =>
          entry.viewerIds.includes(viewer.grantId),
        );
        if (!share) throw liveShareNotAdmitted();
        const pinned = file.pins[viewer.grantId];
        if (pinned !== undefined && pinned !== viewer.userId)
          throw liveShareNotAdmitted();
        return {
          file:
            pinned === undefined
              ? {
                  ...file,
                  pins: { ...file.pins, [viewer.grantId]: viewer.userId },
                }
              : null,
          value: shareScope(share),
        };
      });
    },
  };
}

function shareScope(share: LiveShareHostShare): LiveShareHostScope {
  return {
    shareId: share.shareId,
    kind: share.kind,
    projectId: share.projectId,
    entryId: share.entryId,
    title: share.title,
  };
}

/** The scope of a grant already pinned to this account, or null. */
function pinnedScope(
  file: HostGrantsFile,
  viewer: LiveShareViewerIdentity,
): LiveShareHostScope | null {
  if (file.pins[viewer.grantId] !== viewer.userId) return null;
  const share = file.shares.find((entry) =>
    entry.viewerIds.includes(viewer.grantId),
  );
  return share ? shareScope(share) : null;
}
