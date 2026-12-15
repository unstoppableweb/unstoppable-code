import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { TextDecoder } from 'node:util';
import {
  CoreWorktreeResidueArchiveManifestSchema,
  CoreWorktreeResidueTaskSlotSchema,
  type CoreWorktreeResidueSourceState,
  type CoreWorktreeResidueWarning,
} from '@canopy/protocol/canopy-core';
import {
  journalSchema,
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  type DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { browserTaskScopeTuple } from '@canopy/protocol/browser-profiles';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
} from '../../workspace/read-formats';
import { readWorktreeRowIdentity } from '../../w5/worktree-identity';
import type {
  W5CaptureResult,
  W5FileImage,
} from '../../w5/commit-log/capture-contract';
import {
  type ContainedResidueFs,
  ResidueReadError,
  samePersistedResiduePath,
  type ReadBudget,
  type ResiduePlatform,
  type Listing,
} from './contained-fs';
import { parseWorktreeStoreEntry, residueCheckoutsRoot } from './layout';
import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  worktreeCheckoutRootOfManifest,
} from '../../workspace/worktree-checkout-location';
import {
  sourceComplete,
  type ArchiveOwner,
  type OwnerSet,
  type OwnerSnapshot,
  type ResidueRowsSource,
  type RowOwner,
  type SlotOwner,
} from './types';

const hash = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex');
export { sourceComplete } from './types';
export function emptyOwners<T>(
  state: CoreWorktreeResidueSourceState = 'absent',
): OwnerSet<T> {
  return {
    source: {
      state,
      records: 0,
      issues: state === 'absent' || state === 'ok' ? 0 : 1,
    },
    fingerprint: state,
    values: [],
  };
}
function problem<T>(
  owner: OwnerSet<T>,
  state: CoreWorktreeResidueSourceState = 'partial',
): void {
  owner.source.issues += 1;
  const ranks: CoreWorktreeResidueSourceState[] = [
    'ok',
    'absent',
    'partial',
    'unreadable',
    'recovery-pending',
    'oversized',
    'unsafe',
  ];
  if (ranks.indexOf(state) > ranks.indexOf(owner.source.state))
    owner.source.state = state;
}
function fromListing<T>(listing: Listing): OwnerSet<T> {
  return emptyOwners<T>(
    listing.state === 'scanned'
      ? 'ok'
      : listing.state === 'absent'
        ? 'absent'
        : listing.state === 'unsafe'
          ? 'unsafe'
          : listing.reason === 'permission'
            ? 'unreadable'
            : 'partial',
  );
}
function json(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
function format(bytes: Buffer | undefined, state: string): WorkspaceFileRead {
  if (state === 'absent') return { state: 'absent' };
  if (!bytes) return { state: 'unreadable' };
  try {
    return {
      state: 'present',
      raw: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    };
  } catch {
    return { state: 'unreadable' };
  }
}
/** A late shared-worker result is ignored, never terminated or restarted. */
export async function waitForCapture<T>(
  capture: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  if (Date.now() >= deadline || signal?.aborted)
    throw new ResidueReadError('unreadable', 'time-budget');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(capture),
      new Promise<never>((_resolve, reject): void => {
        abort = (): void =>
          reject(new ResidueReadError('unreadable', 'time-budget'));
        timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
        signal?.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}
function captureFailure(error: unknown): CoreWorktreeResidueSourceState {
  const details =
    typeof error === 'object' && error !== null && 'details' in error
      ? error.details
      : undefined;
  const capture =
    typeof details === 'object' && details !== null && 'capture' in details
      ? details.capture
      : undefined;
  if (capture === 'limit-exceeded') return 'oversized';
  if (
    capture === 'root-changed' ||
    capture === 'confinement-unavailable' ||
    capture === 'unsupported-platform'
  )
    return 'unsafe';
  return 'unreadable';
}
interface RowsRead {
  owner: OwnerSet<RowOwner>;
  indexHasWorkspace: boolean;
  cowork: boolean;
  checkoutRoot: string;
}
export async function captureRows(
  workspaceId: string,
  rows: ResidueRowsSource,
  budget: ReadBudget,
  captureDeadline: number,
  dataRoot: string,
  platform: ResiduePlatform = 'linux',
): Promise<RowsRead> {
  let images: {
    kind: string;
    bytes?: Buffer;
    state: CoreWorktreeResidueSourceState;
  }[] = [];
  let capture: W5CaptureResult | undefined;
  const owner = emptyOwners<RowOwner>('ok');
  {
    try {
      capture = await waitForCapture(
        () =>
          rows.capture(
            {
              files: [
                { kind: 'index' },
                { kind: 'manifest', workspaceId },
                { kind: 'worktrees', workspaceId },
              ],
              discoverWorkspaces: false,
            },
            undefined,
            { launch: 'never' },
          ),
        captureDeadline,
        budget.signal,
      );
      images = ['index', 'manifest', 'worktrees'].map((kind) => {
        const image: W5FileImage | undefined = capture?.files.find(
          (file) =>
            file.kind === kind &&
            (file.kind === 'index' ||
              ('workspaceId' in file && file.workspaceId === workspaceId)),
        );
        if (!image) return { kind, state: 'unreadable' };
        if (image.state === 'present')
          return {
            kind,
            bytes: Buffer.from(image.base64, 'base64'),
            state: 'ok',
          };
        return {
          kind,
          state:
            image.state === 'absent'
              ? 'absent'
              : image.reason === 'io'
                ? 'unreadable'
                : 'unsafe',
        };
      });
      if (
        capture.log.unresolvedCommits > 0 ||
        capture.log.files.some((file) => file.state !== 'applied')
      )
        problem(owner, 'recovery-pending');
    } catch (error) {
      const failed = emptyOwners<RowOwner>(captureFailure(error));
      if (error instanceof ResidueReadError && error.reason === 'time-budget')
        failed.warnings = [{ code: 'time-budget' }];
      return {
        owner: failed,
        indexHasWorkspace: false,
        cowork: false,
        checkoutRoot: LEGACY_WORKTREE_CHECKOUTS_DIR,
      };
    }
  }
  const indexImage = images.find((image) => image.kind === 'index');
  const manifestImage = images.find((image) => image.kind === 'manifest');
  const rowsImage = images.find((image) => image.kind === 'worktrees');
  const index = readWorkspaceIndex(
    format(indexImage?.bytes, indexImage?.state ?? 'unreadable'),
    () => undefined,
  );
  const manifest = readWorkspaceManifest(
    format(manifestImage?.bytes, manifestImage?.state ?? 'unreadable'),
  );
  const list = readWorktreeList(
    format(rowsImage?.bytes, rowsImage?.state ?? 'unreadable'),
    workspaceId,
  );
  const checkoutRoot = worktreeCheckoutRootOfManifest(
    manifest.authority === 'ok' ? manifest.document : undefined,
  );
  const checkoutsRoot = residueCheckoutsRoot(
    dataRoot,
    workspaceId,
    checkoutRoot,
    platform,
  );
  const pathMod = platform === 'win32' ? win32 : posix;
  for (const image of images)
    if (image.state !== 'ok' && image.state !== 'absent')
      problem(owner, image.state);
  for (const state of [index.authority, manifest.authority])
    if (state !== 'ok' && state !== 'absent') problem(owner, state);
  if (list.authority === 'ok') {
    owner.values = list.worktrees.map((row) => ({
      ...row,
      // A record names its symlink by absolute path; only one directly in
      // this workspace's checkouts folder can own a scanned checkout entry.
      links: Array.isArray(row.compatibilitySymlinks)
        ? row.compatibilitySymlinks.flatMap((link: unknown) => {
            if (
              typeof link !== 'object' ||
              link === null ||
              !('path' in link) ||
              typeof link.path !== 'string'
            )
              return [];
            const normalized =
              platform === 'win32' ? link.path.replace(/\//g, '\\') : link.path;
            return samePersistedResiduePath(
              pathMod.dirname(normalized),
              checkoutsRoot,
              platform,
            )
              ? [pathMod.basename(normalized)]
              : [];
          })
        : [],
    }));
    if (!list.complete || list.unreadableRowIds.length) problem(owner);
  } else if (list.authority === 'unreadable') problem(owner, 'unreadable');
  else if (owner.source.state === 'ok') owner.source.state = 'absent';
  owner.source.records = owner.values.length;
  owner.fingerprint = hash(
    JSON.stringify({
      images: images.map((image) => ({
        kind: image.kind,
        state: image.state,
        hash: image.bytes && hash(image.bytes),
      })),
      log: capture?.log,
    }),
  );
  return {
    owner,
    checkoutRoot,
    indexHasWorkspace: index.entries.some((entry) => entry.id === workspaceId),
    cowork:
      index.entries.some(
        (entry) => entry.id === workspaceId && entry.type === 'cowork',
      ) ||
      (manifest.authority === 'ok' && manifest.document.type === 'cowork'),
  };
}

/** An archived container's manifest, as the archive writer names it. */
const ARCHIVE_MANIFEST = 'container.json';
async function markers<T>(
  fs: ContainedResidueFs,
  path: string,
  budget: ReadBudget,
  parse: (name: string, bytes: Buffer) => T | undefined,
  containers = false,
  failure?: (
    name: string,
    state: CoreWorktreeResidueSourceState,
  ) => T | undefined,
): Promise<OwnerSet<T>> {
  const listing = await fs.list(
    path,
    { ...budget, entries: 0, entryLimit: 4096 },
    4096,
  );
  const owner = fromListing<T>(listing);
  const fingerprints: string[] = [];
  owner.warnings = [];
  if (listing.reason === 'entry-budget' || listing.reason === 'time-budget')
    owner.warnings.push({ code: listing.reason });
  if (listing.reason === 'permission')
    owner.warnings.push({ code: 'permission-denied' });
  if (listing.vanished) {
    problem(owner);
    owner.warnings.push({ code: 'vanished-during-scan' });
  }
  if (listing.aliases) {
    problem(owner);
    owner.warnings.push({ code: 'case-alias' });
  }
  for (const entry of listing.entries) {
    const name = entry.name.toString('utf8');
    fingerprints.push(`${entry.name.toString('hex')}:${entry.identity}`);
    try {
      if (
        !(containers
          ? parseWorktreeStoreEntry(
              { id: 'archived-containers', extension: '' },
              name,
            ).key !== undefined
          : /^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) ||
        (containers ? entry.kind !== 'directory' : entry.kind !== 'file')
      )
        throw new ResidueReadError(
          entry.kind === 'symlink' || entry.kind === 'other'
            ? 'unsafe'
            : 'partial',
        );
      const markerPath = containers
        ? fs.join(entry.path, ARCHIVE_MANIFEST)
        : entry.path;
      const bytes = await fs.read(
        markerPath,
        1024 * 1024,
        budget,
        containers
          ? fs.joinRaw(entry.rawPath, ARCHIVE_MANIFEST)
          : entry.rawPath,
      );
      fingerprints.push(hash(bytes), fs.observations.get(markerPath) ?? '');
      const value = parse(name, bytes);
      if (value !== undefined) owner.values.push(value);
    } catch (error) {
      const state = error instanceof ResidueReadError ? error.state : 'partial';
      problem(
        owner,
        state === 'absent' || state === 'unreadable' ? 'partial' : state,
      );
      if (
        error instanceof ResidueReadError &&
        [
          'time-budget',
          'entry-budget',
          'marker-budget',
          'marker-oversized',
        ].includes(error.reason)
      ) {
        const code = error.reason;
        if (
          code === 'time-budget' ||
          code === 'entry-budget' ||
          code === 'marker-budget' ||
          code === 'marker-oversized'
        )
          owner.warnings.push({ code });
      }
      fingerprints.push(`failure:${state}`);
      const value = failure?.(name, state);
      if (value !== undefined) owner.values.push(value);
    }
  }
  owner.source.records = owner.values.length;
  owner.fingerprint = hash(
    JSON.stringify([
      listing.state,
      listing.reason,
      fingerprints.sort(),
      owner.source,
    ]),
  );
  return owner;
}
export async function captureOwners(
  fs: ContainedResidueFs,
  workspaceId: string,
  rows: ResidueRowsSource,
  budget: ReadBudget,
  captureDeadline: number,
): Promise<OwnerSnapshot> {
  const rowsRead = await captureRows(
    workspaceId,
    rows,
    budget,
    captureDeadline,
    fs.root,
    fs.platform,
  );
  const archives = await markers<ArchiveOwner>(
    fs,
    fs.join(fs.root, 'workspaces', workspaceId, 'archived-containers'),
    budget,
    (id, bytes) => {
      const manifest = CoreWorktreeResidueArchiveManifestSchema.parse(
        json(bytes),
      );
      const containerId = parseWorktreeStoreEntry(
        { id: 'archived-containers', extension: '' },
        id,
      ).key;
      if (manifest.id !== containerId || manifest.projectId !== workspaceId)
        throw new ResidueReadError('partial');
      const raw = manifest.originalWorktree;
      const identity = raw
        ? readWorktreeRowIdentity(workspaceId, 'id' in raw ? 1 : 2, raw)
        : null;
      const legacyName =
        !identity && manifest.kind === 'worktree' ? manifest.name : undefined;
      if (
        ((raw !== undefined || manifest.version !== 1) && !identity) ||
        (!identity && manifest.kind === 'worktree' && !legacyName)
      )
        throw new ResidueReadError('partial');
      return {
        id,
        ...(identity && { identity }),
        ...(legacyName && { legacyName }),
        ...(manifest.restoredTo?.kind === 'worktree' && {
          restoredId: manifest.restoredTo.id,
        }),
        state: manifest.executionRestorePending
          ? 'partially-restored'
          : manifest.restoredTo
            ? 'restored-retained'
            : isArchivedContainerExpired(manifest, Date.now())
              ? 'expired-on-disk'
              : 'live',
      };
    },
    true,
    (id, state) => ({
      id,
      state: state === 'absent' ? 'incomplete' : 'unreadable',
    }),
  );
  const journals = await markers<DestructiveRecoveryRecord>(
    fs,
    fs.join(fs.root, 'w5', 'destructive-lifecycles'),
    budget,
    (name, bytes) => {
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name))
        throw new ResidueReadError('partial');
      const journal = journalSchema.parse(json(bytes));
      return journal.workspaceId === workspaceId ? journal : undefined;
    },
  );
  const ignoredSlots: string[] = [];
  const taskSlots = await markers<SlotOwner>(
    fs,
    fs.join(fs.root, 'browser-profiles', 'task-slots'),
    budget,
    (name, bytes) => {
      if (!/^[a-f0-9]{64}\.json$/.test(name))
        throw new ResidueReadError('partial');
      const slot = CoreWorktreeResidueTaskSlotSchema.parse(json(bytes));
      if (hash(browserTaskScopeTuple(slot.scope)) !== name.slice(0, -5))
        throw new ResidueReadError('partial');
      if (
        slot.scope.kind !== 'worktree' ||
        slot.scope.projectId !== workspaceId
      )
        ignoredSlots.push(name.slice(0, -5));
      return slot.scope.kind === 'worktree' &&
        slot.scope.projectId === workspaceId
        ? {
            id: name.slice(0, -5),
            worktreeId: slot.scope.worktreeId,
            ownerCreatedAt: slot.ownerCreatedAt,
            lifecycle: slot.lifecycle,
          }
        : undefined;
    },
  );
  const warnings: CoreWorktreeResidueWarning[] = [];
  for (const source of [rowsRead.owner, archives, journals, taskSlots]) {
    warnings.push(...(source.warnings ?? []));
    if (!sourceComplete(source.source))
      warnings.push({ code: 'owner-source-incomplete' });
    if (source.source.state === 'recovery-pending')
      warnings.push({ code: 'recovery-pending' });
    if (source.source.state === 'oversized')
      warnings.push({ code: 'marker-oversized' });
  }
  return {
    rows: rowsRead.owner,
    archives,
    journals,
    taskSlots,
    warnings,
    ignoredSlots,
    indexHasWorkspace: rowsRead.indexHasWorkspace,
    cowork: rowsRead.cowork,
    checkoutRoot: rowsRead.checkoutRoot,
  };
}
