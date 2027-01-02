import { create, type StateCreator } from 'zustand';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlDiffPayload,
  RemoteControlDiffReadPayload,
  RemoteControlFilePreview,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';
import {
  FileReadRefusedError,
  isFileSaveConflictError,
} from '@canopy/app-core';
import { useCanopyClientStore } from '../CanopyClientProvider';
import {
  CLIENT_STORE_ACTIVATE,
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from '../client-store-lifecycle';
import {
  createAgentFileEditTracker,
  editPathMatchesRelativePath,
  normalizeEditPath,
  type AgentFileEdit,
  type AgentFileEditTracker,
} from './agent-file-edits';
import { mergeInputSkipReason, threeWayMerge } from './three-way-merge';
import {
  analyzeThreeWay,
  resolveOverlaps,
  type OverlapChoice,
  type OverlapRegion,
} from './three-way-conflicts';

export type FileViewMode = 'raw' | 'preview' | 'table';

export type FileViewerStatus = 'idle' | 'loading' | 'saving' | 'error';

export interface FileViewerSession {
  readonly key: string;
  readonly generation?: number;
  readonly request: RemoteControlFileReadPayload;
  readonly preview: RemoteControlFilePreview | null;
  readonly content: string;
  readonly dirty: boolean;
  readonly viewMode: FileViewMode;
  readonly status: FileViewerStatus;
  readonly error: string | null;
  readonly canEdit: boolean;
  readonly externalChange?: FileExternalChange | null;
  readonly baselineStale?: boolean;
  readonly reloadRevision?: number;
  readonly bufferRevision?: number;
  readonly saveConflict?: FileSaveConflict | null;
  readonly savedMerge?: FileSavedMerge | null;
  readonly combinableChange?: FileCombinableChange | null;
  readonly overlap?: FileOverlapComparison | null;
  readonly overlapResolvedRevision?: number;
}

export interface FileOverlapComparison {
  readonly generation: number;
  readonly token: string;
  readonly base: RemoteControlFilePreview;
  readonly ours: string;
  readonly latest: RemoteControlFilePreview;
  readonly regions: readonly OverlapRegion[];
  readonly choices: readonly (OverlapChoice | null)[];
}

export interface FileExternalChange {
  readonly reloading: boolean;
  readonly error: string | null;
  readonly source?: FileChangeSource | null;
}

export type FileChangeSource = 'agent-edit' | 'unknown';

export type FileSaveOrigin = 'user' | 'autosave';

export type FileSaveConflictReason =
  | 'overlap'
  | 'merge-skipped'
  | 'read-unavailable'
  | 'changed-again'
  | 'newer-edits';

export interface FileSaveConflict {
  readonly reason: FileSaveConflictReason;
  readonly source: FileChangeSource | null;
  readonly origin: FileSaveOrigin;
  readonly latest: RemoteControlFilePreview | null;
  readonly resolving: 'overwrite' | 'reload' | null;
  readonly error: FileSaveConflictActionError | null;
  readonly focusRequest: number;
}

export type FileSaveConflictActionError =
  | { readonly kind: 'latest-unavailable' }
  | { readonly kind: 'save-failed'; readonly message: string };

export interface FileSavedMerge {
  readonly revision: number;
  readonly source: FileChangeSource | null;
}

export interface FileCombinableChange {
  readonly source: FileChangeSource | null;
  readonly version: string;
}

export interface FileSaveOptions {
  readonly origin?: FileSaveOrigin;
}

export interface DiffViewerSession {
  readonly key: string;
  readonly request: RemoteControlDiffReadPayload;
  readonly diff: RemoteControlDiffPayload | null;
  readonly status: FileViewerStatus;
  readonly error: string | null;
}

export interface FileViewerState {
  readonly files: Readonly<Record<string, FileViewerSession>>;
  readonly diffs: Readonly<Record<string, DiffViewerSession>>;
  readonly activeFileKey: string | null;
  readonly activeDiffKey: string | null;
  readonly canEdit: boolean;
  readonly endedProjects: Readonly<Record<string, string>>;

  openFile: (request: RemoteControlFileReadPayload) => Promise<string>;
  updateContent: (key: string, content: string) => void;
  saveFile: (key: string, options?: FileSaveOptions) => Promise<boolean>;
  discardEdits: (key: string) => void;
  setViewMode: (key: string, viewMode: FileViewMode) => void;
  closeFile: (key: string) => void;
  withdrawFiles: (
    reasonFor: (
      request: RemoteControlFileReadPayload,
    ) => string | null | undefined,
  ) => void;
  setEndedProjects: (endedProjects: Readonly<Record<string, string>>) => void;
  renamePath: (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
  ) => ReadonlySet<string>;
  refreshFile: (key: string) => Promise<void>;
  markFileChanged: (key: string, source?: FileChangeSource) => void;
  reloadFromDisk: (key: string) => Promise<boolean>;
  dismissExternalChange: (key: string) => void;
  chooseOverlapVersion: (
    key: string,
    token: string,
    passageIndex: number,
    choice: OverlapChoice,
  ) => void;
  overwriteWithEdits: (key: string) => Promise<boolean>;
  notifyFileChanged: (edit: AgentFileEdit) => void;
  openDiff: (request: RemoteControlDiffReadPayload) => Promise<string>;
  closeDiff: (key: string) => void;
}

export function fileViewerKey(request: RemoteControlFileReadPayload): string {
  const root = request.fileRootLocalId ?? request.repoId ?? '';
  return `${request.projectId}:${request.worktreeId}:${root}:${request.relativePath}`;
}

export function diffViewerKey(request: RemoteControlDiffReadPayload): string {
  return `${request.workspaceId}:${request.worktreeId}:${request.repoId ?? ''}:${request.path ?? ''}:${request.source ?? 'combined'}`;
}

const AGENT_EDIT_REPLAY_TOLERANCE_MS = 2 * 60 * 1000;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function previewMtimeMs(
  preview: RemoteControlFilePreview | null | undefined,
): number {
  return preview?.modifiedAt ? Date.parse(preview.modifiedAt) : Number.NaN;
}

function isCompleteTextVersion(preview: RemoteControlFilePreview): boolean {
  return (
    !preview.truncated &&
    !Number.isNaN(previewMtimeMs(preview)) &&
    mergeInputSkipReason(preview.content) === null
  );
}

function savesCombine(
  base: RemoteControlFilePreview,
  content: string,
  latest: RemoteControlFilePreview,
): boolean {
  return (
    isCompleteTextVersion(base) &&
    isCompleteTextVersion(latest) &&
    threeWayMerge(base.content, content, latest.content).kind === 'clean'
  );
}

function carriedChoices(
  previous: FileOverlapComparison,
  regions: readonly OverlapRegion[],
): (OverlapChoice | null)[] {
  const identity = (region: OverlapRegion): string =>
    JSON.stringify([region.base, region.ours, region.theirs]);
  const count = (list: readonly OverlapRegion[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const region of list) {
      const id = identity(region);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  };
  const oldCounts = count(previous.regions);
  const newCounts = count(regions);
  const oldChoices = new Map<string, OverlapChoice | null>();
  previous.regions.forEach((region, index) => {
    oldChoices.set(identity(region), previous.choices[index] ?? null);
  });
  return regions.map((region) => {
    const id = identity(region);
    return oldCounts.get(id) === 1 && newCounts.get(id) === 1
      ? (oldChoices.get(id) ?? null)
      : null;
  });
}

export function createFileViewerStore(
  client: CanopyClient,
): ClientStore<FileViewerState> {
  const canEdit = client.capabilities.fileSystemAccess === 'read-write';
  const lifecycle = {
    activate: (): void => undefined,
    dispose: (): void => undefined,
  };

  const createState: StateCreator<FileViewerState> = (set, get) => {
    const patchFile = (
      key: string,
      patch: Partial<FileViewerSession>,
    ): void => {
      set((state) => {
        const prev = state.files[key];
        if (!prev) {
          return state;
        }
        return { files: { ...state.files, [key]: { ...prev, ...patch } } };
      });
    };

    const generations = new Map<string, number>();
    const currentGeneration = (key: string): number =>
      generations.get(key) ?? 0;
    const invalidateGeneration = (key: string): void => {
      generations.set(key, currentGeneration(key) + 1);
    };

    let readTokenCounter = 0;
    const latestReadTokens = new Map<string, number>();
    const saveEpochs = new Map<string, number>();
    const currentSaveEpoch = (key: string): number => saveEpochs.get(key) ?? 0;
    const inFlightSaves = new Map<
      string,
      { generation: number; promise: Promise<boolean> }
    >();

    const readsInFlight = new Map<string, boolean>();
    const latestReads = new Map<string, Promise<boolean>>();
    const pendingInvalidations = new Set<string>();
    const pendingSources = new Map<string, FileChangeSource>();
    const bufferRevisions = new Map<string, number>();
    const staleBaselines = new Map<string, RemoteControlFilePreview>();
    const baselineKnownStale = (session: FileViewerSession): boolean =>
      session.preview !== null &&
      staleBaselines.get(session.key) === session.preview;
    const latestVersions = new Map<
      string,
      {
        base: RemoteControlFilePreview;
        latest: RemoteControlFilePreview;
        source: FileChangeSource | null;
      }
    >();
    const combinableChangeFor = (
      previous: FileCombinableChange | null | undefined,
      version: string,
      source: FileChangeSource | null,
    ): FileCombinableChange =>
      previous?.version === version && previous.source === source
        ? previous
        : { version, source };
    const attributions = new Map<
      string,
      { source: FileChangeSource; version: string }
    >();
    const sourceForVersion = (
      key: string,
      version: string,
    ): FileChangeSource | null => {
      const attribution = attributions.get(key);
      return attribution?.version === version ? attribution.source : null;
    };
    const queueInvalidation = (key: string, source: FileChangeSource): void => {
      pendingInvalidations.add(key);
      const previous = pendingSources.get(key);
      pendingSources.set(
        key,
        previous === undefined || previous === source ? source : 'unknown',
      );
    };

    const withdrawContent = (key: string, reason: string | null): boolean => {
      if (get().files[key]?.dirty !== false) return false;
      invalidateGeneration(key);
      readsInFlight.delete(key);
      staleBaselines.delete(key);
      latestVersions.delete(key);
      patchFile(key, {
        generation: currentGeneration(key),
        preview: null,
        content: '',
        status: reason === null ? 'idle' : 'error',
        error: reason,
        externalChange: null,
        baselineStale: false,
      });
      return true;
    };

    const releaseLoading = (key: string): void => {
      if (get().files[key]?.status === 'loading') {
        patchFile(key, { status: 'idle' });
      }
    };

    const flushPendingInvalidation = (key: string): void => {
      if (!pendingInvalidations.has(key)) return;
      const session = get().files[key];
      if (!session) {
        pendingInvalidations.delete(key);
        return;
      }
      if (session.status === 'saving' || readsInFlight.has(key)) return;
      void readSession(
        key,
        session.externalChange?.reloading ? 'reload' : 'refresh',
        pendingSources.get(key) ?? 'unknown',
      );
    };

    const readSession = (
      key: string,
      mode: 'open' | 'refresh' | 'reload',
      invalidation: FileChangeSource | null = null,
    ): Promise<boolean> => {
      const read = runRead(key, mode, invalidation);
      latestReads.set(key, read);
      const forget = (): void => {
        if (latestReads.get(key) === read) latestReads.delete(key);
      };
      void read.then(forget, forget);
      return read;
    };

    const settleReadsInFlight = async (key: string): Promise<void> => {
      for (let round = 0; round < 2; round += 1) {
        const read = latestReads.get(key);
        if (!read) return;
        await read.catch(() => false);
      }
    };

    const runRead = async (
      key: string,
      mode: 'open' | 'refresh' | 'reload',
      invalidation: FileChangeSource | null,
    ): Promise<boolean> => {
      const session = get().files[key];
      if (!session) return false;
      const generation = currentGeneration(key);
      readTokenCounter += 1;
      const readToken = readTokenCounter;
      latestReadTokens.set(key, readToken);
      const readCarriesInvalidation =
        invalidation !== null ||
        readsInFlight.get(key) === true ||
        pendingInvalidations.has(key);
      readsInFlight.set(key, readCarriesInvalidation);
      pendingInvalidations.delete(key);
      pendingSources.delete(key);
      const saveEpoch = currentSaveEpoch(key);
      const bufferRevision = bufferRevisions.get(key) ?? 0;
      let preview: RemoteControlFilePreview | null = null;
      let failure: string | null = null;
      let refused = false;
      try {
        preview = await client.query('file.read', session.request);
      } catch (error) {
        failure = errorMessage(error, 'Failed to read file.');
        refused = error instanceof FileReadRefusedError;
      }
      if (currentGeneration(key) !== generation) return false;
      if (preview !== null && invalidation === 'agent-edit') {
        recordAttribution(key, preview.version, invalidation);
      }
      if (latestReadTokens.get(key) !== readToken) return false;
      readsInFlight.delete(key);
      if (refused && withdrawContent(key, failure ?? 'Failed to read file.')) {
        flushPendingInvalidation(key);
        return false;
      }
      const applied = settleRead(key, mode, {
        preview,
        failure,
        saveEpoch,
        bufferRevision,
        invalidation:
          invalidation ?? (readCarriesInvalidation ? 'unknown' : null),
      });
      flushPendingInvalidation(key);
      return applied;
    };

    const recordAttribution = (
      key: string,
      version: string,
      source: FileChangeSource,
    ): void => {
      attributions.set(key, { source, version });
      const conflict = get().files[key]?.saveConflict;
      if (conflict?.latest?.version === version && conflict.source === null) {
        patchConflict(key, { source });
      }
    };

    const patchConflict = (
      key: string,
      patch: Partial<FileSaveConflict>,
    ): void => {
      const conflict = get().files[key]?.saveConflict;
      if (!conflict) return;
      patchFile(key, { saveConflict: { ...conflict, ...patch } });
    };

    let overlapTokenCounter = 0;
    const liveOverlapTokens = new Map<string, string>();
    const deferredOverlaps = new Map<string, string>();
    const rejectedOverlaps = new Map<string, FileOverlapComparison>();

    type OverlapOutcome =
      | {
          readonly kind: 'conflicts';
          readonly comparison: FileOverlapComparison;
        }
      | { readonly kind: 'clean'; readonly content: string }
      | { readonly kind: 'skipped' };

    const analyzeOverlap = (
      key: string,
      base: RemoteControlFilePreview | null,
      ours: string,
      latest: RemoteControlFilePreview,
      previous: FileOverlapComparison | null | undefined,
    ): OverlapOutcome => {
      if (
        base === null ||
        !isCompleteTextVersion(base) ||
        !isCompleteTextVersion(latest)
      ) {
        return { kind: 'skipped' };
      }
      const rejected = rejectedOverlaps.get(key);
      if (
        rejected?.base === base &&
        rejected.ours === ours &&
        rejected.latest.version === latest.version &&
        rejected.latest.content === latest.content
      ) {
        return { kind: 'skipped' };
      }
      rejectedOverlaps.delete(key);
      if (
        previous &&
        previous.base === base &&
        previous.ours === ours &&
        previous.latest.version === latest.version &&
        previous.latest.content === latest.content &&
        liveOverlapTokens.get(key) === previous.token
      ) {
        return { kind: 'conflicts', comparison: previous };
      }
      const analysis = analyzeThreeWay(base.content, ours, latest.content);
      if (analysis.kind === 'skipped') return { kind: 'skipped' };
      if (analysis.kind === 'clean') return analysis;
      const sameVersions =
        previous !== null &&
        previous !== undefined &&
        previous.base === base &&
        previous.latest.version === latest.version &&
        previous.latest.content === latest.content;
      overlapTokenCounter += 1;
      const token = `${currentGeneration(key)}:${overlapTokenCounter}`;
      liveOverlapTokens.set(key, token);
      return {
        kind: 'conflicts',
        comparison: {
          generation: currentGeneration(key),
          token,
          base,
          ours,
          latest,
          regions: analysis.regions,
          choices: sameVersions
            ? carriedChoices(previous, analysis.regions)
            : analysis.regions.map(() => null),
        },
      };
    };

    const clearOverlapState = (key: string): void => {
      liveOverlapTokens.delete(key);
    };

    const adoptLatestWith = (
      key: string,
      content: string,
      latest: RemoteControlFilePreview,
    ): void => {
      const current = get().files[key];
      if (!current) return;
      if (content !== current.content) {
        bufferRevisions.set(key, (bufferRevisions.get(key) ?? 0) + 1);
      }
      staleBaselines.delete(key);
      latestVersions.delete(key);
      deferredOverlaps.delete(key);
      rejectedOverlaps.delete(key);
      clearOverlapState(key);
      const matchesLatest = content === latest.content;
      const baselineChanged = latest.content !== current.preview?.content;
      patchFile(key, {
        preview: latest,
        content,
        bufferRevision: bufferRevisions.get(key) ?? 0,
        combinableChange: null,
        dirty: !matchesLatest,
        externalChange: null,
        saveConflict: null,
        overlap: null,
        baselineStale: false,
        reloadRevision:
          (current.reloadRevision ?? 0) +
          (matchesLatest && baselineChanged ? 1 : 0),
        overlapResolvedRevision:
          (current.overlapResolvedRevision ?? 0) + (matchesLatest ? 0 : 1),
      });
    };

    const overlapIsCurrent = (
      session: FileViewerSession,
      overlap: FileOverlapComparison,
    ): boolean =>
      liveOverlapTokens.get(session.key) === overlap.token &&
      session.preview === overlap.base &&
      session.content === overlap.ours &&
      (session.externalChange != null || session.saveConflict != null);

    const settleRead = (
      key: string,
      mode: 'open' | 'refresh' | 'reload',
      result: {
        preview: RemoteControlFilePreview | null;
        failure: string | null;
        saveEpoch: number;
        bufferRevision: number;
        invalidation: FileChangeSource | null;
      },
    ): boolean => {
      const current = get().files[key];
      if (!current) return false;
      const { preview, failure, saveEpoch, bufferRevision, invalidation } =
        result;
      const saveRaced = currentSaveEpoch(key) !== saveEpoch;

      if (saveRaced && invalidation !== null)
        queueInvalidation(key, invalidation);
      if (preview === null) {
        if (current.overlap && !saveRaced) {
          clearOverlapState(key);
          patchFile(key, { overlap: null });
          if (current.saveConflict) {
            patchConflict(key, { reason: 'read-unavailable', latest: null });
          }
        }
        if (
          mode === 'reload' ||
          current.externalChange ||
          current.saveConflict
        ) {
          releaseLoading(key);
          if (current.saveConflict) {
            patchConflict(key, {
              resolving: null,
              error: { kind: 'latest-unavailable' },
            });
          } else {
            patchFile(key, {
              externalChange: {
                reloading: false,
                error: failure ?? 'Failed to read file.',
                source: current.externalChange?.source ?? null,
              },
            });
          }
          if (mode === 'reload' || current.saveConflict) return false;
        }
        if (!saveRaced) {
          patchFile(key, {
            status: 'error',
            error: failure ?? 'Failed to read file.',
          });
        } else {
          releaseLoading(key);
        }
        return false;
      }

      if (saveRaced) {
        releaseLoading(key);
        if (mode === 'reload') {
          if (current.saveConflict) {
            patchConflict(key, { resolving: null });
          } else {
            patchFile(key, {
              externalChange: current.externalChange
                ? { ...current.externalChange, reloading: false, error: null }
                : null,
            });
          }
        }
        if (invalidation !== null) queueInvalidation(key, invalidation);
        return false;
      }

      if (
        pendingInvalidations.has(key) &&
        (current.baselineStale === true || current.externalChange)
      ) {
        if (
          mode === 'reload' &&
          (bufferRevisions.get(key) ?? 0) !== bufferRevision
        ) {
          patchFile(key, {
            externalChange: { reloading: false, error: null },
          });
        }
        return false;
      }

      const diskChanged = preview.content !== current.preview?.content;
      const nextRevision =
        (current.reloadRevision ?? 0) +
        (current.preview !== null && diskChanged ? 1 : 0);
      const source =
        invalidation === 'agent-edit'
          ? invalidation
          : sourceForVersion(key, preview.version);
      if (current.dirty || mode === 'reload') {
        if (diskChanged && current.preview !== null) {
          staleBaselines.set(key, current.preview);
          latestVersions.set(key, {
            base: current.preview,
            latest: preview,
            source,
          });
          patchFile(key, { baselineStale: true });
        } else {
          latestVersions.delete(key);
        }
      }

      if (mode === 'reload') {
        if (current.saveConflict && !isCompleteTextVersion(preview)) {
          patchConflict(key, {
            resolving: null,
            error: { kind: 'latest-unavailable' },
          });
          return false;
        }
        if ((bufferRevisions.get(key) ?? 0) !== bufferRevision) {
          if (current.saveConflict) {
            const latest = isCompleteTextVersion(preview)
              ? preview
              : current.saveConflict.latest;
            patchConflict(key, {
              resolving: null,
              reason: 'newer-edits',
              latest,
              source: latest
                ? sourceForVersion(key, latest.version)
                : current.saveConflict.source,
            });
          } else {
            patchFile(key, {
              externalChange: {
                reloading: false,
                error: null,
                source: current.externalChange?.source ?? null,
              },
            });
          }
          return false;
        }
        patchFile(key, {
          preview,
          content: preview.content,
          dirty: false,
          status:
            current.status === 'loading' || current.status === 'error'
              ? 'idle'
              : current.status,
          error: null,
          externalChange: null,
          saveConflict: null,
          overlap: null,
          combinableChange: null,
          baselineStale: false,
          reloadRevision: nextRevision,
        });
        clearOverlapState(key);
        deferredOverlaps.delete(key);
        return true;
      }

      if (current.dirty) {
        releaseLoading(key);
        if (current.overlap) {
          settleOverlapRead(key, preview, source);
          return false;
        }
        const outcome =
          current.preview !== null && !current.saveConflict
            ? analyzeOverlap(
                key,
                current.preview,
                current.content,
                preview,
                null,
              )
            : null;
        if (
          outcome?.kind === 'clean' &&
          deferredOverlaps.has(key) &&
          deferredOverlaps.get(key) !== preview.version &&
          !current.externalChange?.reloading
        ) {
          adoptLatestWith(key, outcome.content, preview);
          return false;
        }
        const combinable =
          outcome !== null
            ? outcome.kind === 'clean'
            : current.preview !== null &&
              savesCombine(current.preview, current.content, preview);
        let externalChange = current.externalChange ?? null;
        if (externalChange) {
          externalChange =
            combinable && !externalChange.reloading
              ? null
              : { ...externalChange, source };
          patchFile(key, { externalChange });
        }
        if (
          outcome?.kind === 'conflicts' &&
          !current.externalChange?.reloading
        ) {
          if (deferredOverlaps.get(key) === preview.version) {
            clearOverlapState(key);
            return false;
          }
          deferredOverlaps.delete(key);
          patchFile(key, {
            overlap: outcome.comparison,
            combinableChange: null,
            externalChange: {
              reloading: false,
              error: current.externalChange?.error ?? null,
              source,
            },
          });
          return false;
        }
        if (
          diskChanged &&
          !combinable &&
          current.preview !== null &&
          !current.externalChange &&
          !current.saveConflict
        ) {
          externalChange = { reloading: false, error: null, source };
          patchFile(key, { externalChange });
        }
        patchFile(key, {
          combinableChange:
            diskChanged &&
            combinable &&
            externalChange === null &&
            !current.saveConflict
              ? combinableChangeFor(
                  current.combinableChange,
                  preview.version,
                  source,
                )
              : null,
        });
        return false;
      }

      patchFile(key, {
        preview,
        content: preview.content,
        dirty: false,
        status: 'idle',
        error: null,
        externalChange: null,
        saveConflict: null,
        overlap: null,
        combinableChange: null,
        baselineStale: false,
        reloadRevision: nextRevision,
      });
      clearOverlapState(key);
      deferredOverlaps.delete(key);
      return true;
    };

    const settleOverlapRead = (
      key: string,
      preview: RemoteControlFilePreview,
      source: FileChangeSource | null,
    ): void => {
      const current = get().files[key];
      const overlap = current?.overlap;
      if (!current || !overlap) return;
      if (
        current.externalChange?.reloading ||
        (current.saveConflict && current.saveConflict.resolving !== null)
      ) {
        return;
      }
      const outcome = analyzeOverlap(
        key,
        current.preview,
        current.content,
        preview,
        overlap,
      );
      if (outcome.kind === 'clean') {
        adoptLatestWith(key, outcome.content, preview);
        return;
      }
      const sameVersion = preview.version === overlap.latest.version;
      if (outcome.kind === 'skipped') {
        clearOverlapState(key);
        if (current.saveConflict) {
          patchFile(key, {
            overlap: null,
            saveConflict: {
              ...current.saveConflict,
              reason: 'merge-skipped',
              latest: isCompleteTextVersion(preview) ? preview : null,
              source: sameVersion ? current.saveConflict.source : source,
            },
          });
        } else {
          patchFile(key, {
            overlap: null,
            externalChange: {
              reloading: false,
              error: null,
              source,
            },
          });
        }
        return;
      }
      if (outcome.comparison === overlap) return;
      if (current.saveConflict) {
        patchFile(key, {
          overlap: outcome.comparison,
          saveConflict: {
            ...current.saveConflict,
            latest: preview,
            source,
          },
        });
      } else {
        patchFile(key, {
          overlap: outcome.comparison,
          externalChange: {
            reloading: false,
            error: null,
            ...current.externalChange,
            source,
          },
        });
      }
    };

    const readLatest = async (
      request: RemoteControlFileReadPayload,
    ): Promise<RemoteControlFilePreview | null> => {
      try {
        return await client.query('file.read', request);
      } catch {
        return null;
      }
    };

    const setConflict = (
      key: string,
      conflict: {
        reason: FileSaveConflictReason;
        latest: RemoteControlFilePreview | null;
        origin: FileSaveOrigin;
        focus: boolean;
        source?: FileChangeSource | null;
        comparison?: FileOverlapComparison | null;
      },
    ): void => {
      const current = get().files[key];
      if (!current) return;
      const dirty = current.content !== (current.preview?.content ?? '');
      if (!conflict.comparison) clearOverlapState(key);
      if (!dirty) {
        patchFile(key, {
          status: 'idle',
          error: null,
          saveConflict: null,
          overlap: null,
          combinableChange: null,
        });
        return;
      }
      const previous = current.saveConflict;
      deferredOverlaps.delete(key);
      patchFile(key, {
        status: 'idle',
        error: null,
        dirty,
        externalChange: null,
        overlap: conflict.comparison ?? null,
        combinableChange: null,
        saveConflict: {
          reason: conflict.reason,
          latest: conflict.latest,
          origin: conflict.origin,
          source:
            conflict.source !== undefined
              ? conflict.source
              : conflict.latest
                ? sourceForVersion(key, conflict.latest.version)
                : null,
          resolving: null,
          error: null,
          focusRequest:
            (previous?.focusRequest ?? 0) + (conflict.focus ? 1 : 0),
        },
      });
    };

    const applySavedSnapshot = (
      key: string,
      preview: RemoteControlFilePreview,
      snapshotContent: string,
    ): void => {
      const current = get().files[key];
      if (!current) return;
      clearOverlapState(key);
      deferredOverlaps.delete(key);
      const baselineStale = pendingInvalidations.has(key);
      const externalChange = baselineStale
        ? { reloading: false, error: null }
        : null;
      if (current.content !== snapshotContent) {
        patchFile(key, {
          preview,
          dirty: current.content !== preview.content,
          status: 'idle',
          error: null,
          externalChange,
          baselineStale,
          saveConflict: null,
          overlap: null,
          combinableChange: null,
        });
      } else {
        patchFile(key, {
          preview,
          content: preview.content,
          dirty: false,
          status: 'idle',
          error: null,
          externalChange,
          baselineStale,
          saveConflict: null,
          overlap: null,
          combinableChange: null,
        });
      }
    };

    const applyMergedVersion = (
      key: string,
      preview: RemoteControlFilePreview,
      source: FileChangeSource | null,
    ): void => {
      const current = get().files[key];
      if (!current) return;
      clearOverlapState(key);
      deferredOverlaps.delete(key);
      const baselineStale = pendingInvalidations.has(key);
      const externalChange = baselineStale
        ? { reloading: false, error: null }
        : null;
      patchFile(key, {
        preview,
        content: preview.content,
        dirty: false,
        status: 'idle',
        error: null,
        externalChange,
        baselineStale,
        saveConflict: null,
        overlap: null,
        combinableChange: null,
        savedMerge: {
          revision: (current.savedMerge?.revision ?? 0) + 1,
          source,
        },
      });
    };

    interface SaveSnapshot {
      readonly key: string;
      readonly request: RemoteControlFileReadPayload;
      readonly base: RemoteControlFilePreview;
      readonly content: string;
      readonly generation: number;
      readonly bufferRevision: number;
      readonly origin: FileSaveOrigin;
    }

    const isStale = (snapshot: SaveSnapshot): boolean =>
      currentGeneration(snapshot.key) !== snapshot.generation ||
      !get().files[snapshot.key];

    const settleChangedAgain = (
      key: string,
      newer: RemoteControlFilePreview | null,
      origin: FileSaveOrigin,
      focus: boolean,
    ): void => {
      const current = get().files[key];
      if (!current) return;
      const latest =
        newer !== null && isCompleteTextVersion(newer) ? newer : null;
      const outcome =
        latest === null
          ? null
          : analyzeOverlap(
              key,
              current.preview,
              current.content,
              latest,
              current.overlap,
            );
      if (latest !== null && outcome?.kind === 'clean') {
        adoptLatestWith(key, outcome.content, latest);
        patchFile(key, { status: 'idle', error: null });
        return;
      }
      setConflict(key, {
        reason: 'changed-again',
        latest,
        origin,
        focus,
        comparison: outcome?.kind === 'conflicts' ? outcome.comparison : null,
      });
    };

    const recoverFromStaleSave = async (
      snapshot: SaveSnapshot,
    ): Promise<boolean> => {
      const { key, request, origin } = snapshot;
      const focus = origin === 'user';
      const retainedBeforeRead = latestVersions.get(key);
      const latest = await readLatest(request);
      if (isStale(snapshot)) return false;
      if (latest === null) {
        setConflict(key, {
          reason: 'read-unavailable',
          latest: null,
          origin,
          focus,
        });
        return false;
      }
      if (
        !isCompleteTextVersion(latest) ||
        !isCompleteTextVersion(snapshot.base)
      ) {
        setConflict(key, {
          reason: 'merge-skipped',
          latest: isCompleteTextVersion(latest) ? latest : null,
          origin,
          focus,
        });
        return false;
      }
      if ((bufferRevisions.get(key) ?? 0) !== snapshot.bufferRevision) {
        setConflict(key, { reason: 'newer-edits', latest, origin, focus });
        return false;
      }
      const merge = analyzeOverlap(
        key,
        snapshot.base,
        snapshot.content,
        latest,
        get().files[key]?.overlap,
      );
      if (merge.kind !== 'clean') {
        setConflict(key, {
          reason: merge.kind === 'conflicts' ? 'overlap' : 'merge-skipped',
          latest,
          origin,
          focus,
          comparison: merge.kind === 'conflicts' ? merge.comparison : null,
        });
        return false;
      }
      const source = sourceForVersion(key, latest.version);
      if (
        get().files[key]?.preview === snapshot.base &&
        latestVersions.get(key) === retainedBeforeRead
      ) {
        if (latest.content !== snapshot.base.content) {
          latestVersions.set(key, { base: snapshot.base, latest, source });
          staleBaselines.set(key, snapshot.base);
          patchFile(key, { baselineStale: true });
        } else {
          latestVersions.delete(key);
        }
      }
      if (merge.content === latest.content) {
        applyMergedVersion(key, latest, source);
        return true;
      }
      saveEpochs.set(key, currentSaveEpoch(key) + 1);
      let saved: RemoteControlFilePreview;
      try {
        saved = await client.command('file.save', {
          ...request,
          content: merge.content,
          expectedVersion: latest.version,
          expectedModifiedAtMs: previewMtimeMs(latest),
        });
      } catch (error) {
        if (isStale(snapshot)) return false;
        if (!isFileSaveConflictError(error)) {
          const current = get().files[key];
          const known = latestVersions.get(key);
          patchFile(key, {
            status: 'error',
            error: errorMessage(error, 'Failed to save file.'),
            dirty: true,
            combinableChange:
              current?.dirty &&
              !current.externalChange &&
              !current.saveConflict &&
              known !== undefined &&
              known.base === current.preview &&
              savesCombine(known.base, current.content, known.latest)
                ? combinableChangeFor(
                    current.combinableChange,
                    known.latest.version,
                    known.source,
                  )
                : null,
          });
          return false;
        }
        const newer = await readLatest(request);
        if (isStale(snapshot)) return false;
        settleChangedAgain(key, newer, origin, focus);
        return false;
      }
      if (isStale(snapshot)) return true;
      if ((bufferRevisions.get(key) ?? 0) !== snapshot.bufferRevision) {
        setConflict(key, {
          reason: 'newer-edits',
          latest: saved,
          origin,
          focus,
          source,
        });
        return true;
      }
      if (latest.content === snapshot.base.content) {
        applySavedSnapshot(key, saved, snapshot.content);
      } else {
        applyMergedVersion(key, saved, source);
      }
      return true;
    };

    const runSave = async (snapshot: SaveSnapshot): Promise<boolean> => {
      const { key } = snapshot;
      let saved: RemoteControlFilePreview;
      try {
        saved = await client.command('file.save', {
          ...snapshot.request,
          content: snapshot.content,
          expectedVersion: snapshot.base.version,
          expectedModifiedAtMs: previewMtimeMs(snapshot.base),
        });
      } catch (error) {
        if (isStale(snapshot)) return false;
        if (isFileSaveConflictError(error)) {
          return recoverFromStaleSave(snapshot);
        }
        patchFile(key, {
          status: 'error',
          error: errorMessage(error, 'Failed to save file.'),
          dirty: true,
        });
        return false;
      }
      if (isStale(snapshot)) return true;
      applySavedSnapshot(key, saved, snapshot.content);
      return true;
    };

    const runTransaction = (
      key: string,
      generation: number,
      work: () => Promise<boolean>,
    ): Promise<boolean> => {
      const transaction: { generation: number; promise: Promise<boolean> } = {
        generation,
        promise: Promise.resolve(false),
      };
      transaction.promise = (async (): Promise<boolean> => {
        try {
          return await work();
        } finally {
          if (
            currentGeneration(key) === generation &&
            pendingInvalidations.has(key)
          ) {
            const current = get().files[key];
            if (current && !current.saveConflict) {
              patchFile(key, {
                baselineStale: true,
                externalChange: current.externalChange ?? {
                  reloading: false,
                  error: null,
                },
                combinableChange: null,
              });
            }
          }
          if (inFlightSaves.get(key) === transaction) {
            inFlightSaves.delete(key);
          }
          if (currentGeneration(key) === generation) {
            flushPendingInvalidation(key);
          }
        }
      })();
      inFlightSaves.set(key, transaction);
      return transaction.promise;
    };

    const savedAndClean = (
      key: string,
      generation: number,
      committed: boolean,
    ): boolean =>
      committed &&
      (currentGeneration(key) !== generation ||
        get().files[key]?.dirty !== true);

    let unsubscribeChat: (() => void) | null = null;
    let editTracker: AgentFileEditTracker | null = null;
    lifecycle.activate = (): void => {
      if (unsubscribeChat) return;
      const tracker = createAgentFileEditTracker({
        notBeforeMs: Date.now() - AGENT_EDIT_REPLAY_TOLERANCE_MS,
      });
      editTracker = tracker;
      unsubscribeChat = client.subscribe('chat.message', (event) => {
        if (!event.message.parts?.length) return;
        const edits = tracker.ingest(event);
        if (edits.length === 0) return;
        const state = get();
        if (Object.keys(state.files).length === 0) return;
        for (const edit of edits) state.notifyFileChanged(edit);
      });
    };
    lifecycle.dispose = (): void => {
      unsubscribeChat?.();
      unsubscribeChat = null;
      editTracker?.clear();
      editTracker = null;
      for (const session of Object.values(get().files)) {
        invalidateGeneration(session.key);
        patchFile(session.key, {
          status:
            session.status === 'loading' || session.status === 'saving'
              ? 'idle'
              : session.status,
          externalChange: session.externalChange
            ? { ...session.externalChange, reloading: false }
            : null,
          saveConflict: session.saveConflict
            ? { ...session.saveConflict, resolving: null }
            : null,
        });
      }
      readsInFlight.clear();
      inFlightSaves.clear();
      bufferRevisions.clear();
      pendingInvalidations.clear();
      pendingSources.clear();
      attributions.clear();
      latestReadTokens.clear();
      liveOverlapTokens.clear();
      deferredOverlaps.clear();
      rejectedOverlaps.clear();
    };

    return {
      files: {},
      diffs: {},
      activeFileKey: null,
      activeDiffKey: null,
      canEdit,
      endedProjects: {},

      async openFile(request): Promise<string> {
        const key = fileViewerKey(request);
        const existing = get().files[key];
        const sessionCapabilities =
          client.capabilitiesFor?.(request.projectId) ?? client.capabilities;
        const sessionCanEdit =
          sessionCapabilities.fileSystemAccess === 'read-write';
        if (
          existing &&
          (existing.dirty ||
            existing.status === 'loading' ||
            existing.status === 'saving' ||
            readsInFlight.has(key))
        ) {
          patchFile(key, { canEdit: sessionCanEdit });
          set({ activeFileKey: key });
          if (existing.status === 'saving') {
            queueInvalidation(key, 'unknown');
          } else if (readsInFlight.has(key)) {
            await settleReadsInFlight(key);
          } else if (existing.dirty) {
            await readSession(key, 'refresh');
          }
          return key;
        }
        set((state) => {
          const prev = state.files[key];
          const session: FileViewerSession = prev
            ? {
                ...prev,
                status: 'loading',
                error: null,
                canEdit: sessionCanEdit,
              }
            : {
                key,
                generation: currentGeneration(key),
                request,
                preview: null,
                content: '',
                dirty: false,
                viewMode: 'preview',
                status: 'loading',
                error: null,
                canEdit: sessionCanEdit,
                externalChange: null,
                baselineStale: false,
                reloadRevision: 0,
                bufferRevision: 0,
                saveConflict: null,
                savedMerge: null,
                combinableChange: null,
              };
          return {
            files: { ...state.files, [key]: session },
            activeFileKey: key,
          };
        });
        await readSession(key, 'open');
        return key;
      },

      updateContent(key, content): void {
        const prev = get().files[key];
        if (!prev) {
          return;
        }
        const contentChanged = content !== prev.content;
        if (contentChanged) {
          bufferRevisions.set(key, (bufferRevisions.get(key) ?? 0) + 1);
        }
        const clearError = contentChanged && prev.status === 'error';
        const dirty = content !== (prev.preview?.content ?? '');
        const latest = latestVersions.get(key);
        const recheck =
          dirty &&
          contentChanged &&
          latest !== undefined &&
          latest.base === prev.preview &&
          !prev.externalChange &&
          !prev.saveConflict;
        const combinableChange = !dirty
          ? null
          : recheck
            ? savesCombine(latest.base, content, latest.latest)
              ? combinableChangeFor(
                  prev.combinableChange,
                  latest.latest.version,
                  latest.source,
                )
              : null
            : (prev.combinableChange ?? null);
        patchFile(key, {
          content,
          dirty,
          bufferRevision: bufferRevisions.get(key) ?? 0,
          combinableChange,
          ...(clearError ? { status: 'idle', error: null } : {}),
        });
        if (prev.overlap && contentChanged && !dirty) {
          clearOverlapState(key);
          patchFile(key, { overlap: null });
        } else if (prev.overlap && contentChanged) {
          const outcome = analyzeOverlap(
            key,
            prev.preview,
            content,
            prev.overlap.latest,
            prev.overlap,
          );
          if (outcome.kind === 'clean' && prev.externalChange?.reloading) {
            clearOverlapState(key);
            patchFile(key, { overlap: null });
          } else if (outcome.kind === 'clean') {
            adoptLatestWith(key, outcome.content, prev.overlap.latest);
          } else if (outcome.kind === 'conflicts') {
            patchFile(key, { overlap: outcome.comparison });
            if (outcome.comparison.choices.every((entry) => entry !== null)) {
              const choice = outcome.comparison.choices[0];
              if (choice != null) {
                get().chooseOverlapVersion(
                  key,
                  outcome.comparison.token,
                  0,
                  choice,
                );
              }
            }
          } else {
            clearOverlapState(key);
            patchFile(key, { overlap: null });
            if (prev.saveConflict)
              patchConflict(key, { reason: 'merge-skipped' });
          }
          return;
        }
        if (
          prev.dirty &&
          !dirty &&
          (prev.externalChange ||
            prev.saveConflict ||
            prev.baselineStale === true ||
            baselineKnownStale(prev))
        ) {
          if (prev.saveConflict) patchFile(key, { saveConflict: null });
          if (!prev.externalChange) {
            patchFile(key, {
              externalChange: { reloading: false, error: null },
            });
          }
          get().markFileChanged(key, 'unknown');
        }
      },

      async saveFile(key, options): Promise<boolean> {
        const origin = options?.origin ?? 'user';
        const session = get().files[key];
        if (!session) {
          return false;
        }
        if (!session.dirty) {
          return true;
        }
        if (!session.canEdit) {
          patchFile(key, {
            status: 'error',
            error: 'File editing is not available on this host.',
          });
          return false;
        }
        if (origin === 'autosave' && deferredOverlaps.has(key)) return false;
        if (session.overlap && !session.saveConflict) {
          if (origin === 'user') {
            setConflict(key, {
              reason: 'overlap',
              latest: session.overlap.latest,
              origin,
              focus: true,
              source: session.externalChange?.source ?? null,
              comparison: session.overlap,
            });
          }
          return false;
        }
        if (session.saveConflict) {
          if (origin === 'user') {
            patchConflict(key, {
              focusRequest: session.saveConflict.focusRequest + 1,
            });
          }
          return false;
        }

        const active = inFlightSaves.get(key);
        if (active) {
          return active.promise.then((ok) => {
            if (!ok) {
              const conflict = get().files[key]?.saveConflict;
              if (
                origin === 'user' &&
                currentGeneration(key) === active.generation &&
                conflict
              ) {
                patchConflict(key, { focusRequest: conflict.focusRequest + 1 });
              }
              return false;
            }
            const latest = get().files[key];
            if (
              latest &&
              latest.dirty &&
              currentGeneration(key) === active.generation
            ) {
              return get().saveFile(key, options);
            }
            return true;
          });
        }

        const base = session.preview;
        if (base === null || Number.isNaN(previewMtimeMs(base))) {
          patchFile(key, {
            status: 'error',
            error:
              'Unable to save because the file version is unavailable. Reopen the file and try again.',
          });
          return false;
        }
        const generation = currentGeneration(key);
        const snapshot: SaveSnapshot = {
          key,
          request: session.request,
          base,
          content: session.content,
          generation,
          bufferRevision: bufferRevisions.get(key) ?? 0,
          origin,
        };

        saveEpochs.set(key, currentSaveEpoch(key) + 1);

        if (readsInFlight.get(key) === true) pendingInvalidations.add(key);
        readsInFlight.delete(key);
        patchFile(key, { status: 'saving', error: null });

        const committed = await runTransaction(key, generation, () =>
          runSave(snapshot),
        );
        return savedAndClean(key, generation, committed);
      },

      discardEdits(key): void {
        const prev = get().files[key];
        if (!prev || prev.status === 'saving') {
          return;
        }
        if (prev.saveConflict) {
          void get().reloadFromDisk(key);
          return;
        }
        bufferRevisions.set(key, (bufferRevisions.get(key) ?? 0) + 1);
        const content = prev.preview?.content ?? '';
        clearOverlapState(key);
        deferredOverlaps.delete(key);
        if (prev.overlap) patchFile(key, { overlap: null });
        if (
          !prev.externalChange &&
          !prev.saveConflict &&
          prev.baselineStale !== true &&
          !baselineKnownStale(prev)
        ) {
          patchFile(key, {
            content,
            dirty: false,
            status: 'idle',
            error: null,
            externalChange: null,
            saveConflict: null,
            combinableChange: null,
            bufferRevision: bufferRevisions.get(key) ?? 0,
          });
          return;
        }
        patchFile(key, {
          content,
          dirty: false,
          combinableChange: null,
          bufferRevision: bufferRevisions.get(key) ?? 0,
        });
        void get().reloadFromDisk(key);
      },

      setViewMode(key, viewMode): void {
        patchFile(key, { viewMode });
      },

      closeFile(key): void {
        invalidateGeneration(key);
        inFlightSaves.delete(key);
        latestReadTokens.delete(key);
        saveEpochs.delete(key);
        readsInFlight.delete(key);
        pendingInvalidations.delete(key);
        pendingSources.delete(key);
        bufferRevisions.delete(key);
        staleBaselines.delete(key);
        latestVersions.delete(key);
        attributions.delete(key);
        liveOverlapTokens.delete(key);
        deferredOverlaps.delete(key);
        rejectedOverlaps.delete(key);
        set((state) => {
          if (!(key in state.files)) {
            return state;
          }
          const files = { ...state.files };
          delete files[key];
          return {
            files,
            activeFileKey:
              state.activeFileKey === key ? null : state.activeFileKey,
          };
        });
      },

      withdrawFiles(reasonFor): void {
        for (const { key, request, preview } of Object.values(get().files)) {
          const reason = reasonFor(request);
          if (reason === undefined || (reason === null && preview !== null))
            continue;
          withdrawContent(key, reason);
        }
      },

      setEndedProjects(endedProjects): void {
        set({ endedProjects });
      },

      renamePath(from, toRelativePath): ReadonlySet<string> {
        const root = fileViewerKey({ ...from, relativePath: '' });
        const prefix = `${from.relativePath}/`;
        const files = { ...get().files };
        const moved = new Map<string, string>();
        const move = <V>(map: Map<string, V>, at: string, to: string): void => {
          const value = map.get(at);
          if (value === undefined) return;
          map.delete(at);
          map.set(to, value);
        };
        for (const session of Object.values(get().files)) {
          const path = session.request.relativePath;
          if (
            fileViewerKey({ ...session.request, relativePath: '' }) !== root ||
            (path !== from.relativePath && !path.startsWith(prefix)) ||
            session.status === 'loading' ||
            session.status === 'saving' ||
            readsInFlight.has(session.key) ||
            inFlightSaves.has(session.key) ||
            latestReads.has(session.key) ||
            (session.saveConflict?.resolving ?? null) !== null
          )
            continue;
          const relativePath =
            toRelativePath + path.slice(from.relativePath.length);
          const request = { ...session.request, relativePath };
          const key = fileViewerKey(request);
          if (files[key] !== undefined) continue;
          move(generations, session.key, key);
          move(latestReadTokens, session.key, key);
          move(saveEpochs, session.key, key);
          move(pendingSources, session.key, key);
          move(bufferRevisions, session.key, key);
          move(staleBaselines, session.key, key);
          move(latestVersions, session.key, key);
          move(attributions, session.key, key);
          move(liveOverlapTokens, session.key, key);
          move(deferredOverlaps, session.key, key);
          move(rejectedOverlaps, session.key, key);
          if (pendingInvalidations.delete(session.key))
            pendingInvalidations.add(key);
          const old = session.preview;
          const preview =
            old?.path.endsWith(path) === true
              ? {
                  ...old,
                  path:
                    old.path.slice(0, old.path.length - path.length) +
                    relativePath,
                }
              : old;
          const rebase = <
            V extends { readonly base: RemoteControlFilePreview },
          >(
            value: V,
          ): V =>
            preview !== null && value.base === old
              ? { ...value, base: preview }
              : value;
          if (preview !== null && staleBaselines.get(key) === old)
            staleBaselines.set(key, preview);
          const latest = latestVersions.get(key);
          if (latest !== undefined) latestVersions.set(key, rebase(latest));
          const rejected = rejectedOverlaps.get(key);
          if (rejected !== undefined)
            rejectedOverlaps.set(key, rebase(rejected));
          delete files[session.key];
          files[key] = {
            ...session,
            key,
            request,
            preview,
            overlap: session.overlap
              ? rebase(session.overlap)
              : session.overlap,
          };
          moved.set(session.key, key);
        }
        if (moved.size === 0) return new Set();
        set((state) => ({
          files,
          activeFileKey:
            state.activeFileKey === null
              ? null
              : (moved.get(state.activeFileKey) ?? state.activeFileKey),
        }));
        return new Set(moved.keys());
      },

      async refreshFile(key): Promise<void> {
        const session = get().files[key];
        if (!session) return;
        if (session.status === 'saving') {
          queueInvalidation(key, 'unknown');
          return;
        }
        if (session.status === 'loading' || readsInFlight.has(key)) return;
        await readSession(key, 'refresh');
      },

      markFileChanged(key, source = 'unknown'): void {
        const session = get().files[key];
        if (!session) return;
        if (
          session.status === 'saving' ||
          session.status === 'loading' ||
          readsInFlight.has(key)
        ) {
          queueInvalidation(key, source);
          return;
        }
        void readSession(key, 'refresh', source);
      },

      async reloadFromDisk(key): Promise<boolean> {
        const session = get().files[key];
        if (
          !session ||
          session.status === 'saving' ||
          session.externalChange?.reloading === true ||
          (session.saveConflict != null &&
            session.saveConflict.resolving !== null)
        ) {
          return false;
        }
        bufferRevisions.set(key, (bufferRevisions.get(key) ?? 0) + 1);
        patchFile(key, {
          bufferRevision: bufferRevisions.get(key) ?? 0,
          combinableChange: null,
        });
        if (session.saveConflict) {
          patchConflict(key, { resolving: 'reload', error: null });
        } else {
          patchFile(key, {
            externalChange: {
              reloading: true,
              error: null,
              source:
                session.externalChange?.source ??
                session.combinableChange?.source ??
                null,
            },
          });
        }
        return readSession(key, 'reload');
      },

      async overwriteWithEdits(key): Promise<boolean> {
        const session = get().files[key];
        const conflict = session?.saveConflict;
        if (
          !session ||
          !conflict ||
          conflict.resolving !== null ||
          session.status === 'saving' ||
          inFlightSaves.has(key)
        ) {
          return false;
        }
        const generation = currentGeneration(key);
        const latest = conflict.latest;
        if (latest === null || !isCompleteTextVersion(latest)) {
          patchConflict(key, { resolving: 'overwrite', error: null });
          const fetched = await readLatest(session.request);
          if (currentGeneration(key) !== generation) return false;
          if (fetched === null || !isCompleteTextVersion(fetched)) {
            patchConflict(key, {
              resolving: null,
              error: { kind: 'latest-unavailable' },
            });
            return false;
          }
          patchConflict(key, {
            resolving: null,
            reason: 'changed-again',
            latest: fetched,
            source: sourceForVersion(key, fetched.version),
          });
          return false;
        }
        const snapshotContent = session.content;
        saveEpochs.set(key, currentSaveEpoch(key) + 1);
        readsInFlight.delete(key);
        patchFile(key, {
          status: 'saving',
          error: null,
          saveConflict: { ...conflict, resolving: 'overwrite', error: null },
        });
        const stale = (): boolean =>
          currentGeneration(key) !== generation || !get().files[key];
        const committed = await runTransaction(
          key,
          generation,
          async (): Promise<boolean> => {
            let saved: RemoteControlFilePreview;
            try {
              saved = await client.command('file.save', {
                ...session.request,
                content: snapshotContent,
                expectedVersion: latest.version,
                expectedModifiedAtMs: previewMtimeMs(latest),
              });
            } catch (error) {
              if (stale()) return false;
              if (isFileSaveConflictError(error)) {
                const newer = await readLatest(session.request);
                if (stale()) return false;
                settleChangedAgain(key, newer, conflict.origin, false);
                return false;
              }
              patchFile(key, { status: 'idle' });
              patchConflict(key, {
                resolving: null,
                error: {
                  kind: 'save-failed',
                  message: errorMessage(error, 'Failed to save file.'),
                },
              });
              return false;
            }
            if (stale()) return true;
            applySavedSnapshot(key, saved, snapshotContent);
            return true;
          },
        );
        return savedAndClean(key, generation, committed);
      },

      dismissExternalChange(key): void {
        const session = get().files[key];
        if (!session?.externalChange || session.externalChange.reloading) {
          return;
        }
        if (session.overlap) {
          deferredOverlaps.set(key, session.overlap.latest.version);
          clearOverlapState(key);
        }
        const latest = latestVersions.get(key);
        patchFile(key, {
          externalChange: null,
          overlap: null,
          combinableChange:
            session.dirty &&
            !session.saveConflict &&
            latest !== undefined &&
            latest.base === session.preview &&
            savesCombine(latest.base, session.content, latest.latest)
              ? combinableChangeFor(
                  session.combinableChange,
                  latest.latest.version,
                  latest.source,
                )
              : null,
        });
      },

      chooseOverlapVersion(key, token, passageIndex, choice): void {
        const session = get().files[key];
        const overlap = session?.overlap;
        if (
          !session ||
          !overlap ||
          overlap.token !== token ||
          (choice !== 'ours' && choice !== 'theirs') ||
          !Number.isInteger(passageIndex) ||
          passageIndex < 0 ||
          passageIndex >= overlap.regions.length ||
          session.status === 'saving' ||
          inFlightSaves.has(key) ||
          session.externalChange?.reloading === true ||
          (session.saveConflict != null &&
            session.saveConflict.resolving !== null) ||
          !overlapIsCurrent(session, overlap)
        ) {
          return;
        }
        const choices = overlap.choices.map((previous, index) =>
          index === passageIndex ? choice : previous,
        );
        const complete = choices.filter(
          (entry): entry is OverlapChoice => entry !== null,
        );
        if (complete.length !== choices.length) {
          patchFile(key, { overlap: { ...overlap, choices } });
          return;
        }
        const resolution = resolveOverlaps(
          overlap.base.content,
          overlap.ours,
          overlap.latest.content,
          complete,
        );
        if (resolution.kind === 'resolved') {
          adoptLatestWith(key, resolution.content, overlap.latest);
          return;
        }
        if (resolution.kind === 'invalid') {
          const outcome = analyzeOverlap(
            key,
            session.preview,
            session.content,
            overlap.latest,
            null,
          );
          if (outcome.kind === 'conflicts') {
            patchFile(key, { overlap: outcome.comparison });
            return;
          }
          if (outcome.kind === 'clean') {
            adoptLatestWith(key, outcome.content, overlap.latest);
            return;
          }
        }
        rejectedOverlaps.set(key, overlap);
        clearOverlapState(key);
        if (session.saveConflict) {
          patchFile(key, {
            overlap: null,
            saveConflict: { ...session.saveConflict, reason: 'merge-skipped' },
          });
        } else {
          patchFile(key, { overlap: null });
        }
      },

      notifyFileChanged(edit): void {
        const sessions = Object.values(get().files).filter(
          (session) =>
            edit.scope.projectIds.includes(session.request.projectId) &&
            edit.scope.worktreeIds.includes(session.request.worktreeId) &&
            (edit.scope.fileRootLocalId === undefined ||
              session.request.fileRootLocalId === edit.scope.fileRootLocalId) &&
            (edit.scope.fileRootLocalId !== undefined ||
              edit.scope.repoId === undefined ||
              (session.request.fileRootLocalId === undefined &&
                session.request.repoId === edit.scope.repoId)),
        );
        if (sessions.length === 0) return;
        const keys = new Set<string>();
        for (const rawPath of edit.paths) {
          const target = normalizeEditPath(rawPath);
          if (!target) continue;
          const matches = sessions.filter((session) =>
            editPathMatchesRelativePath(target, session.request.relativePath),
          );
          if (matches.length === 0) continue;
          const identities = new Set(
            matches.map((session) => {
              const path =
                normalizeEditPath(session.request.relativePath)?.path ?? '';
              return JSON.stringify([
                session.request.fileRootLocalId ?? session.request.repoId ?? '',
                target.caseInsensitive ? path.toLowerCase() : path,
              ]);
            }),
          );
          if (identities.size !== 1) continue;
          for (const session of matches) keys.add(session.key);
        }
        keys.forEach((key) => get().markFileChanged(key, 'agent-edit'));
      },

      async openDiff(request): Promise<string> {
        const key = diffViewerKey(request);
        set((state) => ({
          diffs: {
            ...state.diffs,
            [key]: {
              key,
              request,
              diff: state.diffs[key]?.diff ?? null,
              status: 'loading',
              error: null,
            },
          },
          activeDiffKey: key,
        }));
        try {
          const diff = await client.query('diff.read', request);
          set((state) => {
            const prev = state.diffs[key];
            if (!prev) {
              return state;
            }
            return {
              diffs: {
                ...state.diffs,
                [key]: { ...prev, diff, status: 'idle', error: null },
              },
            };
          });
        } catch (error) {
          set((state) => {
            const prev = state.diffs[key];
            if (!prev) {
              return state;
            }
            return {
              diffs: {
                ...state.diffs,
                [key]: {
                  ...prev,
                  status: 'error',
                  error: errorMessage(error, 'Failed to read diff.'),
                },
              },
            };
          });
        }
        return key;
      },

      closeDiff(key): void {
        set((state) => {
          if (!(key in state.diffs)) {
            return state;
          }
          const diffs = { ...state.diffs };
          delete diffs[key];
          return {
            diffs,
            activeDiffKey:
              state.activeDiffKey === key ? null : state.activeDiffKey,
          };
        });
      },
    };
  };
  const store: ClientStore<FileViewerState> =
    create<FileViewerState>(createState);
  store[CLIENT_STORE_ACTIVATE] = (): void => lifecycle.activate();
  store[CLIENT_STORE_DISPOSE] = (): void => lifecycle.dispose();
  return store;
}

const fileViewerStoreKey = Symbol('file-viewer-store');

export function useFileViewerStoreApi(): ClientStore<FileViewerState> {
  return useCanopyClientStore<FileViewerState>(
    fileViewerStoreKey,
    createFileViewerStore,
  );
}

export function useFileViewerStore<TSelected>(
  selector: (state: FileViewerState) => TSelected,
): TSelected {
  return useFileViewerStoreApi()(selector);
}
