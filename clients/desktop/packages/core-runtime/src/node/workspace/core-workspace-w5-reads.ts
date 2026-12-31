import { isAbsolute } from 'node:path';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import type {
  W5CaptureFile,
  W5FileImage,
} from '../w5/commit-log/capture-contract';
import type { W5RecordImageReaders } from '../w5/record-image-repositories';
import type { WorkspaceIndexStoredSnapshot } from '../w5/workspace-index-repository';
import type { WorkspaceManifestRead } from '../w5/workspace-manifest-repository';
import { readW5ManifestView } from '../w5/workspace-metadata/manifest-edit';
import type {
  W5WorktreeListReadRow,
  WorktreeListRead,
} from '../w5/worktree-list-repository';
import type { WorkspaceIndexReadEntry } from './read-formats';
import { normalizeSuppressedRepoIds } from './source-overlay';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';
import {
  assertCheckoutResolves,
  readOverlaidRepos,
  type CheckoutRepo,
  type CheckoutWorkspaceConfig,
  type WorkspaceCheckoutReads,
} from './workspace-checkout-reads';
import {
  normalizeCoreWorkspaceActivitySectionOrder,
  workspaceStorageUnavailable,
  type CoreWorkspaceManifestRead,
  type CoreWorkspaceProjectionReads,
  type CoreWorkspaceSidebarRead,
  type CoreWorkspaceSidebarWorkspace,
  type CoreWorktreeListRead,
  type CoreWorktreeRow,
} from './core-workspace-projection';

/*
 * The projection's read port over W5 record images alone (CAN-7239). It
 * decides what W5 data can: an unreadable manifest's direct-read fallback, a
 * workspace left out for an unreadable manifest or a single-repo without an
 * absolute `repoPath`, unreadable entries and rows. With checkout reads
 * (CAN-8809) it also applies the source overlay and leaves out a workspace
 * whose checkout configs the sidebar's resolution can't read, as Electron
 * main does. What only Electron main decides stays out: RR1 tombstones.
 */

/** A manifest read as the desktop config read normalizes it. */
export function w5CoreWorkspaceManifestRead(
  read: WorkspaceManifestRead,
): CoreWorkspaceManifestRead & { readonly repoPath?: string } {
  // An absent or unreadable manifest reads as the default configuration.
  if (read.authority !== 'ok')
    return {
      authority: read.authority,
      type: 'multi-repo',
      repositories: [],
      fields: { alwaysShow: true },
    };
  const { document } = read;
  const { view } = readW5ManifestView(document);
  const { startPage } = document;
  return {
    authority: 'ok',
    type: view.type,
    ...(view.repoPath !== undefined && { repoPath: view.repoPath }),
    ...(view.sourceRepoPath !== undefined && {
      sourceRepoPath: view.sourceRepoPath,
    }),
    repositories: view.repos,
    ...(view.owner?.organizationId !== undefined && {
      organizationId: view.owner.organizationId,
    }),
    fields: {
      // Only an explicit opt-in to recency is stored; manual is the default.
      itemSortMode:
        document.itemSortMode === 'last-updated' ? 'last-updated' : 'manual',
      alwaysShow:
        typeof document.alwaysShow === 'boolean'
          ? document.alwaysShow
          : view.temporary === true
            ? undefined
            : true,
      ...((startPage === null || isProjectStartPage(startPage)) && {
        startPage,
      }),
    },
    stored: {
      itemSortMode: document.itemSortMode,
      alwaysShow: document.alwaysShow,
      startPage,
    },
  };
}

/** A list row always has its display name; a stored outcome may not. */
type CoreWorktreeListRow = CoreWorktreeRow & { readonly displayName: string };

/** Optional fields of the wrong JSON type read as unset. */
function readRow(row: W5WorktreeListReadRow): CoreWorktreeListRow {
  const { label, healthIssue, setupPhase, trackedBaseBranch } = row;
  return {
    uuid: row.uuid,
    displayName: row.displayName,
    branchName: row.branchName,
    createdAt: row.createdAt,
    ...(typeof label === 'string' && { label }),
    ...(healthIssue !== undefined && { healthIssue }),
    ...(setupPhase !== undefined && { setupPhase }),
    ...((typeof trackedBaseBranch === 'string' ||
      trackedBaseBranch === null) && { trackedBaseBranch }),
  };
}

function worktreeListRead(
  read: WorktreeListRead<CoreWorktreeListRow>,
): CoreWorktreeListRead {
  return read.authority === 'ok'
    ? {
        rows: read.worktrees,
        authority: read.complete ? 'ok' : 'partial',
        recentlyRemoved: false,
      }
    : { rows: [], authority: read.authority, recentlyRemoved: false };
}

/** The list's overlay source, as the effective config read keeps it. */
function overlaySource(
  manifest: CoreWorkspaceManifestRead,
): string | undefined {
  return manifest.type === 'single-repo' || !manifest.sourceRepoPath
    ? undefined
    : manifest.sourceRepoPath;
}

/** The frozen images a read view serves, so a parse of one is made once. */
export interface CoreWorkspaceW5ReadImages {
  /** The frozen image a read of `file` returns; undefined reads it unmemoized. */
  image(file: W5CaptureFile): W5FileImage | undefined;
  /** Each parse the memo could not answer. */
  onParse?(): void;
}

type StoredIndex = WorkspaceIndexStoredSnapshot<
  WorkspaceIndexReadEntry<string>
>;

// Keyed by frozen image: a cache-served view serves the same images again.
// The readers' policies are fixed in this module, so the image alone keys them.
const indexMemo = new WeakMap<W5FileImage, Promise<StoredIndex>>();
const manifestMemo = new WeakMap<W5FileImage, Promise<WorkspaceManifestRead>>();
const worktreesMemo = new WeakMap<
  W5FileImage,
  Promise<WorktreeListRead<CoreWorktreeListRow>>
>();

/** Shared parses are read-only: a projection that edits one throws. */
function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value))
    return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

async function memoized<T>(
  memo: WeakMap<W5FileImage, Promise<T>>,
  images: CoreWorkspaceW5ReadImages | undefined,
  file: W5CaptureFile,
  read: () => Promise<T>,
): Promise<T> {
  const image = images?.image(file);
  if (!image || !Object.isFrozen(image)) return read();
  let value = memo.get(image);
  if (!value) {
    images?.onParse?.();
    value = read().then((result) => {
      deepFreeze(result);
      return result;
    });
    memo.set(image, value);
    void value.catch(() => memo.delete(image));
  }
  return value;
}

/** The fields of a read manifest the checkout reads use. */
function checkoutConfig(
  document: Readonly<Record<string, unknown>>,
): CheckoutWorkspaceConfig {
  const { view } = readW5ManifestView(document);
  return {
    type: view.type,
    ...(view.repoPath !== undefined && { repoPath: view.repoPath }),
    ...(view.sourceRepoPath !== undefined && {
      sourceRepoPath: view.sourceRepoPath,
    }),
    repos: view.repos,
    ...(view.scripts !== undefined && { scripts: view.scripts }),
    suppressedRepoIds: normalizeSuppressedRepoIds(document.suppressedRepoIds),
  };
}

/** What the projection reads a workspace manifest and its checkouts with. */
export interface CoreWorkspaceW5ReadSources {
  /** The manifest normalizer Electron main reads with (CAN-8809); required, so a manifest it rejects is never projected. */
  readonly normalizer: WorkspaceConfigNormalizer;
  /**
   * The checkout reads, per call, uncached and read-only; without them the
   * overlay and resolution are left to Electron main.
   */
  readonly checkout?: WorkspaceCheckoutReads;
}

export function createW5CoreWorkspaceProjectionReads(
  readers: W5RecordImageReaders,
  images: CoreWorkspaceW5ReadImages | undefined,
  sources: CoreWorkspaceW5ReadSources,
): CoreWorkspaceProjectionReads {
  const { normalizer, checkout } = sources;
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifests = readers.manifest();
  const worktrees = readers.worktrees<CoreWorktreeListRow>(readRow);
  const index = {
    readStored: (): Promise<StoredIndex> =>
      memoized(indexMemo, images, { kind: 'index' }, () =>
        indexReader.readStored(),
      ),
  };
  const readStoredManifest = (
    workspaceId: string,
  ): Promise<WorkspaceManifestRead> =>
    memoized(manifestMemo, images, { kind: 'manifest', workspaceId }, () =>
      manifests.read(workspaceId),
    );
  /** The manifest with its overlay applied, and what the checkout reads used. */
  async function readCheckedManifest(workspaceId: string): Promise<{
    manifest: ReturnType<typeof w5CoreWorkspaceManifestRead>;
    checked?: {
      config: CheckoutWorkspaceConfig;
      repos: readonly CheckoutRepo[];
    };
  }> {
    const stored = await readStoredManifest(workspaceId);
    // A manifest the desktop normalizers reject reads as unreadable, as main reads it.
    const read: WorkspaceManifestRead =
      stored.authority === 'ok' &&
      normalizer.normalizeWorkspaceConfig(stored).authority === 'unreadable'
        ? { authority: 'unreadable' }
        : stored;
    const manifest = w5CoreWorkspaceManifestRead(read);
    if (!checkout || read.authority !== 'ok') return { manifest };
    const config = checkoutConfig(read.document);
    const repos = await readOverlaidRepos(config, checkout);
    return {
      manifest: { ...manifest, repositories: repos },
      checked: { config, repos },
    };
  }
  const readManifest = async (
    workspaceId: string,
  ): Promise<ReturnType<typeof w5CoreWorkspaceManifestRead>> =>
    (await readCheckedManifest(workspaceId)).manifest;
  const readWorktrees = async (
    workspaceId: string,
  ): Promise<CoreWorktreeListRead> =>
    worktreeListRead(
      await memoized(
        worktreesMemo,
        images,
        { kind: 'worktrees', workspaceId },
        () => worktrees.read(workspaceId),
      ),
    );

  /** Null for a workspace a listing leaves out. */
  async function sidebarWorkspace(
    entry: WorkspaceIndexReadEntry<string>,
    indexStored: Record<string, unknown> | undefined,
  ): Promise<CoreWorkspaceSidebarWorkspace | null> {
    const [{ manifest, checked }, list] = await Promise.all([
      readCheckedManifest(entry.id),
      entry.type === 'cowork' ? undefined : readWorktrees(entry.id),
    ]);
    if (manifest.authority === 'unreadable') return null;
    if (
      entry.type === 'single-repo' &&
      (!manifest.repoPath || !isAbsolute(manifest.repoPath))
    )
      return null;
    if (checkout && checked)
      await assertCheckoutResolves(
        entry.type,
        checked.config,
        checked.repos,
        checkout,
      );
    const sourceRepoPath = overlaySource(manifest);
    return {
      index: entry,
      ...(indexStored && { indexStored }),
      ...(manifest.authority && { manifestAuthority: manifest.authority }),
      ...(manifest.authority === 'ok' && {
        manifest: { fields: manifest.fields, stored: manifest.stored },
      }),
      ...(manifest.organizationId !== undefined && {
        organizationId: manifest.organizationId,
      }),
      repositories: manifest.repositories,
      ...(sourceRepoPath !== undefined && { sourceRepoPath }),
      ...(list && { worktrees: list }),
    };
  }

  return {
    async readSidebar(): Promise<CoreWorkspaceSidebarRead> {
      const snapshot = await index.readStored();
      const loaded = await Promise.all(
        snapshot.entries.map(async (entry, position) => {
          try {
            const workspace = await sidebarWorkspace(
              entry,
              snapshot.storedFields[position],
            );
            return workspace && { workspace, order: entry.order };
          } catch {
            // A workspace whose reads fail is left out, as the sidebar does.
            return null;
          }
        }),
      );
      return {
        indexAuthority: snapshot.authority,
        indexedWorkspaceIds: snapshot.entries.map((entry) => entry.id),
        workspaces: loaded
          .flatMap((entry) => (entry ? [entry] : []))
          .sort((left, right) => left.order - right.order)
          .map(({ workspace }) => workspace),
      };
    },
    async readIndexEntry(workspaceId) {
      const snapshot = await index.readStored();
      if (snapshot.authority === 'unreadable')
        throw workspaceStorageUnavailable(snapshot.unserved);
      // The first entry with the id.
      const position = snapshot.entries.findIndex(
        (candidate) => candidate.id === workspaceId,
      );
      const entry = snapshot.entries[position];
      const stored = snapshot.storedFields[position];
      return entry && stored ? { entry, stored } : null;
    },
    readManifest,
    readWorktrees,
  };
}
