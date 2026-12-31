import { create } from 'zustand';
import type { JobStatus } from '@/lib/pipelineDetailsView';
import type { PipelineDetailsSelection } from '@/components/activity/details/PipelineDetailsNav';
import type {
  BreadcrumbEntry,
  PipelineExecutionDetailTarget,
} from '@/components/activity/details/pipelineDetailTypes';
import {
  EMPTY_PIPELINE_DETAIL_SESSION_STATE,
  type PipelineDetailSession,
  type PipelineDetailSessionState,
  type PipelineDetailSessionUpdater,
} from '@/components/activity/details/pipelineDetailSession';

export interface PipelinePanelUiEntry {
  readonly executionId: string;
  readonly viewStack: readonly BreadcrumbEntry[];
  readonly selection: PipelineDetailsSelection;
  readonly statusFilter: JobStatus | 'all';
  readonly navExpandedOverride?: boolean;
  readonly title?: string;
  readonly revealNonce: number;
}

export type PipelinePanelUiPatch = Partial<
  Omit<PipelinePanelUiEntry, 'executionId' | 'revealNonce'>
>;

export interface PipelinePanelUiState {
  entries: Readonly<Record<string, PipelinePanelUiEntry>>;
  sessions: Readonly<Record<string, PipelineDetailSessionState>>;
}

const EMPTY_STACK: readonly BreadcrumbEntry[] = Object.freeze([]);

export function pipelinePanelUiKey(ownerKey: string, panelId: string): string {
  return `${ownerKey}::${panelId}`;
}

export function defaultPipelinePanelUiEntry(
  executionId: string,
): PipelinePanelUiEntry {
  return {
    executionId,
    viewStack: EMPTY_STACK,
    selection: null,
    statusFilter: 'all',
    revealNonce: 0,
  };
}

export const PIPELINE_PANEL_NAV_AUTO_COLLAPSE_WIDTH_PX = 768;

export type PipelinePanelWidthClass = 'wide' | 'narrow';

export function classifyPipelinePanelWidth(
  width: number,
): PipelinePanelWidthClass | null {
  if (!(width > 0)) return null;
  return width < PIPELINE_PANEL_NAV_AUTO_COLLAPSE_WIDTH_PX ? 'narrow' : 'wide';
}

export function resolvePipelinePanelNavExpanded(
  navExpandedOverride: boolean | undefined,
  widthClass: PipelinePanelWidthClass,
): boolean {
  return navExpandedOverride ?? widthClass === 'wide';
}

function selectionForTarget(
  target: PipelineExecutionDetailTarget,
): PipelineDetailsSelection {
  if (target.entry === 'cost') return { entry: 'cost' };
  if (target.entry === 'definition') return { entry: 'definition' };
  if (target.jobId === undefined) return null;
  return target.variantJobId !== undefined
    ? { jobId: target.jobId, variantJobId: target.variantJobId }
    : { jobId: target.jobId };
}

export const usePipelinePanelUiStore = create<PipelinePanelUiState>(() => ({
  entries: {},
  sessions: {},
}));

export function selectPipelinePanelUiEntry(
  state: PipelinePanelUiState,
  key: string,
  executionId: string,
): PipelinePanelUiEntry | undefined {
  const entry = state.entries[key];
  return entry?.executionId === executionId ? entry : undefined;
}

function currentEntry(
  state: PipelinePanelUiState,
  key: string,
  executionId: string,
): PipelinePanelUiEntry {
  return (
    selectPipelinePanelUiEntry(state, key, executionId) ??
    defaultPipelinePanelUiEntry(executionId)
  );
}

export function patchPipelinePanelUi(
  key: string,
  executionId: string,
  patch: PipelinePanelUiPatch,
): void {
  usePipelinePanelUiStore.setState((state) => {
    const previous = currentEntry(state, key, executionId);
    const sessionStale =
      state.entries[key] !== undefined &&
      state.entries[key].executionId !== executionId;
    const next: PipelinePanelUiEntry = { ...previous, ...patch };
    return {
      entries: { ...state.entries, [key]: next },
      ...(sessionStale ? { sessions: omitKey(state.sessions, key) } : {}),
    };
  });
}

export function requestPipelinePanelReveal(request: {
  ownerKey: string;
  panelId: string;
  executionId: string;
  target: PipelineExecutionDetailTarget;
}): void {
  const key = pipelinePanelUiKey(request.ownerKey, request.panelId);
  usePipelinePanelUiStore.setState((state) => {
    const previous = currentEntry(state, key, request.executionId);
    const sessionStale =
      state.entries[key] !== undefined &&
      state.entries[key].executionId !== request.executionId;
    const next: PipelinePanelUiEntry = {
      ...previous,
      viewStack: request.target.viewStack
        ? [...request.target.viewStack]
        : EMPTY_STACK,
      selection: selectionForTarget(request.target),
      statusFilter: 'all',
      revealNonce: previous.revealNonce + 1,
    };
    return {
      entries: { ...state.entries, [key]: next },
      ...(sessionStale ? { sessions: omitKey(state.sessions, key) } : {}),
    };
  });
}

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [candidate, value] of Object.entries(record)) {
    if (candidate !== key) next[candidate] = value;
  }
  return next;
}

export function getPipelinePanelSession(key: string): PipelineDetailSession {
  return {
    read: (): PipelineDetailSessionState =>
      usePipelinePanelUiStore.getState().sessions[key] ??
      EMPTY_PIPELINE_DETAIL_SESSION_STATE,
    update: (updater: PipelineDetailSessionUpdater): void => {
      usePipelinePanelUiStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [key]: updater(
            state.sessions[key] ?? EMPTY_PIPELINE_DETAIL_SESSION_STATE,
          ),
        },
      }));
    },
  };
}

export function releasePipelinePanelUi(key: string): void {
  const state = usePipelinePanelUiStore.getState();
  if (state.entries[key] === undefined && state.sessions[key] === undefined) {
    return;
  }
  usePipelinePanelUiStore.setState({
    entries: omitKey(state.entries, key),
    sessions: omitKey(state.sessions, key),
  });
}

export function listPipelinePanelUiKeysForOwner(ownerKey: string): string[] {
  const prefix = `${ownerKey}::`;
  const state = usePipelinePanelUiStore.getState();
  const keys = new Set<string>();
  for (const key of [
    ...Object.keys(state.entries),
    ...Object.keys(state.sessions),
  ]) {
    if (key.startsWith(prefix)) keys.add(key);
  }
  return Array.from(keys);
}

export function releasePipelinePanelUiForOwner(ownerKey: string): void {
  for (const key of listPipelinePanelUiKeysForOwner(ownerKey)) {
    releasePipelinePanelUi(key);
  }
}

export function selectPipelinePanelTitle(
  state: PipelinePanelUiState,
  panelId: string,
  executionId: string,
): string | undefined {
  const suffix = `::${panelId}`;
  for (const [key, entry] of Object.entries(state.entries)) {
    if (key.endsWith(suffix) && entry.executionId === executionId) {
      return entry.title;
    }
  }
  return undefined;
}
