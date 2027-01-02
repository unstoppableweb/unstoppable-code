import type { LedgerClient } from '@canopy/app-core';
import {
  LEDGER_DEFAULT_STATUS_BY_TYPE,
  LEDGER_PUBLIC_ENTRY_TYPES,
  isLedgerTerminalStatus,
  isSameLedgerPipelinePause,
  type LedgerAddEntryParams,
  type LedgerEntry,
  type LedgerFileRef,
  type LedgerOwnerCandidate,
  type LedgerOwnerTarget,
  type LedgerPublicEntryType,
  type LedgerStatus,
} from '@canopy/protocol/canopy-core/core/ledger';
import type {
  LedgerViewOwnerPage,
  LedgerViewReceipt,
  LedgerViewResult,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import type { LedgerViewSelectOptions } from './create-ledger-view-store';
import { readLedgerOpenDescendants } from './ledger-open-descendants';
import { keepCause, thrownResult } from './ledger-view-results';

export interface LedgerViewDraft {
  readonly type: LedgerPublicEntryType;
  readonly title: string;
  readonly content: string;
  readonly highlights: readonly string[];
  readonly referenceFiles: readonly LedgerFileRef[];
  readonly status: LedgerStatus;
  readonly owner: LedgerOwnerCandidate | null;
  readonly parent: { readonly entryId: string; readonly title: string } | null;
  readonly supersedes: {
    readonly entryId: string;
    readonly title: string;
  } | null;
}

export interface LedgerViewWriteProblem {
  readonly reason: string;
  readonly message: string;
}

export interface LedgerViewUnconfirmedSend {
  readonly requestKey: string;
  readonly params: string;
}

export interface LedgerViewComposerState {
  readonly draft: LedgerViewDraft | null;
  readonly shown: boolean;
  readonly saving: boolean;
  readonly requestKey: string | null;
  readonly unconfirmed: readonly LedgerViewUnconfirmedSend[];
  readonly problem: LedgerViewWriteProblem | null;
  readonly adoptedId: string | null;
}

export interface LedgerViewCorrectionState {
  readonly draft: LedgerViewDraft;
  readonly saving: boolean;
  readonly requestKey: string;
  readonly unconfirmed: readonly LedgerViewUnconfirmedSend[];
  readonly problem: LedgerViewWriteProblem | null;
}

export interface LedgerViewOwnersState {
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly candidates: readonly LedgerOwnerCandidate[];
  readonly problem: LedgerViewWriteProblem | null;
}

export type LedgerViewChangeNotice =
  | 'conflict'
  | 'owner_unavailable'
  | 'closed'
  | 'failed';

export interface LedgerViewChangeRequest {
  readonly entryId: string;
  readonly requestKey: string;
  readonly expectedRevision: number;
  readonly status?: LedgerStatus;
  readonly owner?: LedgerOwnerTarget;
  readonly openChildren?: 'complete' | 'detach';
}

export interface LedgerViewEntryChangeState {
  readonly saving: boolean;
  readonly request: LedgerViewChangeRequest | null;
  readonly notice: LedgerViewChangeNotice | null;
  readonly message: string | null;
}

export interface LedgerViewSavedAdopted {
  readonly adoptedId: string;
  readonly entryId: string;
}

export interface LedgerViewWriteSlice {
  readonly composer: LedgerViewComposerState;
  readonly corrections: Readonly<Record<string, LedgerViewCorrectionState>>;
  readonly owners: LedgerViewOwnersState;
  readonly change: LedgerViewEntryChangeState;
  readonly closeIntent: {
    readonly entryId: string;
    readonly status: LedgerStatus;
    readonly openCount: number;
    readonly openCountIsLowerBound: boolean;
  } | null;
  readonly resolveCloseIntent: (
    choice: 'cancel' | 'detach' | 'complete',
  ) => Promise<void>;
  readonly savedAdopted: LedgerViewSavedAdopted | null;
  readonly startEntry: () => void;
  readonly startCorrection: (entry: LedgerCorrectionTarget) => void;
  readonly updateCorrection: (
    entryId: string,
    patch: Partial<LedgerViewDraft>,
  ) => void;
  readonly submitCorrection: (entryId: string) => Promise<string | null>;
  readonly cancelCorrection: (entryId: string) => void;
  readonly adoptDraft: (draft: LedgerViewDraft, adoptedId: string) => boolean;
  readonly releaseDraft: () => LedgerViewDraft | null;
  readonly updateDraft: (patch: Partial<LedgerViewDraft>) => void;
  readonly hideDraft: () => void;
  readonly discardDraft: () => void;
  readonly submitDraft: () => Promise<void>;
  readonly loadOwners: () => Promise<void>;
  readonly changeStatus: (status: LedgerStatus) => Promise<void>;
  readonly assignOwner: (owner: LedgerOwnerCandidate | null) => Promise<void>;
  readonly changeStatusOf: (
    entryId: string,
    status: LedgerStatus,
  ) => Promise<void>;
  readonly assignOwnerOf: (
    entryId: string,
    owner: LedgerOwnerCandidate | null,
  ) => Promise<void>;
  readonly retryChange: () => Promise<void>;
  readonly dismissChangeNotice: () => void;
}

export interface LedgerViewWriteHostState extends LedgerViewWriteSlice {
  readonly selectedEntryId: string | null;
  readonly detail: {
    readonly status: 'idle' | 'loading' | 'ready' | 'problem';
    readonly view: { readonly entry: { readonly entry: LedgerEntry } } | null;
  };
}

export type LedgerViewWriteUpdate =
  | Partial<LedgerViewWriteSlice>
  | ((state: LedgerViewWriteHostState) => Partial<LedgerViewWriteSlice>);

type LedgerDraftSlotState = Pick<
  LedgerViewCorrectionState,
  'draft' | 'saving' | 'requestKey' | 'unconfirmed' | 'problem'
>;

interface LedgerDraftSlot {
  readonly correctionEntryId: string | null;
  readonly read: () => LedgerDraftSlotState | null;
  readonly update: (
    updater: (state: LedgerDraftSlotState) => LedgerDraftSlotState,
  ) => void;
}

export interface LedgerViewWriteContext {
  readonly client: LedgerClient;
  readonly scope: LedgerViewScope;
  readonly get: () => LedgerViewWriteHostState;
  readonly set: (update: LedgerViewWriteUpdate) => void;
  readonly newRequestKey: () => string;
  readonly refreshList: (ownEntryId?: string) => Promise<void>;
  readonly reloadDetail: (entryId: string) => Promise<void>;
  readonly rereadDetail: (entryId: string) => Promise<void>;
  readonly select: (
    entryId: string,
    options?: LedgerViewSelectOptions,
  ) => Promise<void>;
}

export type LedgerCorrectionTarget = Pick<
  LedgerEntry,
  'entryId' | 'type' | 'title'
>;

export const CLOSED_COMPOSER: LedgerViewComposerState = {
  draft: null,
  shown: false,
  saving: false,
  requestKey: null,
  unconfirmed: [],
  problem: null,
  adoptedId: null,
};

export const EMPTY_LEDGER_VIEW_CORRECTIONS: Readonly<
  Record<string, LedgerViewCorrectionState>
> = Object.freeze({});

export const IDLE_OWNERS: LedgerViewOwnersState = {
  status: 'idle',
  candidates: [],
  problem: null,
};

export const IDLE_CHANGE: LedgerViewEntryChangeState = {
  saving: false,
  request: null,
  notice: null,
  message: null,
};

function isPublicType(type: string): type is LedgerPublicEntryType {
  return LEDGER_PUBLIC_ENTRY_TYPES.some((publicType) => publicType === type);
}

export function blankLedgerViewDraft(
  type: LedgerPublicEntryType,
): LedgerViewDraft {
  return {
    type,
    title: '',
    content: '',
    highlights: [],
    referenceFiles: [],
    status: LEDGER_DEFAULT_STATUS_BY_TYPE[type],
    owner: null,
    parent: null,
    supersedes: null,
  };
}

export function applyLedgerDraftPatch(
  draft: LedgerViewDraft,
  patch: Partial<LedgerViewDraft>,
): LedgerViewDraft {
  const next: LedgerViewDraft = { ...draft, ...patch };
  const status =
    patch.type !== undefined &&
    patch.status === undefined &&
    draft.status === LEDGER_DEFAULT_STATUS_BY_TYPE[draft.type]
      ? LEDGER_DEFAULT_STATUS_BY_TYPE[patch.type]
      : next.status;
  return { ...next, status };
}

export function ledgerDraftMovable(composer: LedgerViewComposerState): boolean {
  return (
    composer.draft !== null &&
    composer.draft.supersedes === null &&
    !composer.saving &&
    composer.unconfirmed.length === 0
  );
}

export function defaultLedgerRequestKey(): string {
  return globalThis.crypto.randomUUID();
}

function problemOf(
  result: Exclude<LedgerViewResult<unknown>, { status: 'ok' }>,
): LedgerViewWriteProblem {
  return result.status === 'unavailable'
    ? { reason: result.reason, message: '' }
    : keepCause({ reason: result.reason, message: result.message }, result);
}

export function ledgerDraftAddParams(
  draft: LedgerViewDraft,
): LedgerAddEntryParams {
  const title = draft.title.trim();
  const highlights = draft.highlights
    .map((highlight) => highlight.trim())
    .filter((highlight) => highlight.length > 0);
  return {
    type: draft.type,
    ...(title.length > 0 ? { title } : {}),
    content: draft.content.trim(),
    ...(highlights.length > 0 ? { highlights } : {}),
    ...(draft.referenceFiles.length > 0
      ? { referenceFiles: [...draft.referenceFiles] }
      : {}),
    status: draft.status,
    owner:
      draft.owner === null || draft.owner.isSelf
        ? 'self'
        : {
            actorId: draft.owner.actor.actorId,
            eligibilityToken: draft.owner.eligibilityToken,
          },
    ...(draft.type === 'TASK' &&
    draft.supersedes === null &&
    draft.parent !== null
      ? { parentEntryId: draft.parent.entryId }
      : {}),
    ...(draft.supersedes === null
      ? {}
      : { supersedesEntryId: draft.supersedes.entryId }),
  };
}

function serializedParams(draft: LedgerViewDraft): string {
  return JSON.stringify(ledgerDraftAddParams(draft));
}

export function isLedgerDraftComplete(draft: LedgerViewDraft): boolean {
  return draft.content.trim().length > 0;
}

export function ledgerViewHoldsDraft(
  state: Pick<LedgerViewWriteSlice, 'composer' | 'corrections'>,
): boolean {
  return (
    state.composer.draft !== null || Object.keys(state.corrections).length > 0
  );
}

export interface LedgerViewWrites {
  readonly slice: LedgerViewWriteSlice;
  readonly changeFor: (entryId: string | null) => LedgerViewEntryChangeState;
  readonly reset: () => void;
}

export function createLedgerViewWriteSlice(
  context: LedgerViewWriteContext,
): LedgerViewWrites {
  const { client, scope, get, newRequestKey } = context;
  let ownersGeneration = 0;
  let viewGeneration = 0;
  const unanswered = new Map<string, LedgerViewChangeRequest>();
  let pendingClose: LedgerViewChangeRequest | null = null;
  const uncheckedClosures = new Map<string, string | null>();
  const outcomes = new Map<string, LedgerViewEntryChangeState>();
  const setSlice = (update: LedgerViewWriteUpdate): void => {
    context.set(update);
  };

  const draftSlotState = (
    state: LedgerViewWriteHostState,
    correctionEntryId: string | null,
  ): LedgerDraftSlotState | null => {
    if (correctionEntryId !== null) {
      return state.corrections[correctionEntryId] ?? null;
    }
    const { composer } = state;
    if (composer.draft === null || composer.requestKey === null) return null;
    return {
      draft: composer.draft,
      saving: composer.saving,
      requestKey: composer.requestKey,
      unconfirmed: composer.unconfirmed,
      problem: composer.problem,
    };
  };

  const createDraftSlot = (
    correctionEntryId: string | null,
  ): LedgerDraftSlot => ({
    correctionEntryId,
    read: (): LedgerDraftSlotState | null =>
      draftSlotState(get(), correctionEntryId),
    update: (updater): void => {
      setSlice((state) => {
        const current = draftSlotState(state, correctionEntryId);
        if (current === null) return {};
        const next = updater(current);
        if (correctionEntryId === null) {
          return { composer: { ...state.composer, ...next } };
        }
        const correction = state.corrections[correctionEntryId];
        if (correction === undefined) return {};
        return {
          corrections: {
            ...state.corrections,
            [correctionEntryId]: { ...correction, ...next },
          },
        };
      });
    },
  });

  const composerSlot = createDraftSlot(null);

  const removeCorrection = (entryId: string): void => {
    setSlice((state) => {
      if (state.corrections[entryId] === undefined) return {};
      const remaining = Object.fromEntries(
        Object.entries(state.corrections).filter(([key]) => key !== entryId),
      );
      return {
        corrections:
          Object.keys(remaining).length === 0
            ? EMPTY_LEDGER_VIEW_CORRECTIONS
            : remaining,
      };
    });
  };

  const loadOwners = async (): Promise<void> => {
    const generation = ++ownersGeneration;
    const view = viewGeneration;
    setSlice((state) => ({
      owners: { ...state.owners, status: 'loading', problem: null },
    }));
    const candidates: LedgerOwnerCandidate[] = [];
    let cursor: string | undefined;
    for (;;) {
      let result: LedgerViewResult<LedgerViewOwnerPage>;
      try {
        result = await client.listOwners({
          scope,
          ...(cursor === undefined ? {} : { cursor }),
        });
      } catch (error) {
        result = thrownResult(error);
      }
      if (generation !== ownersGeneration || view !== viewGeneration) return;
      if (result.status !== 'ok') {
        setSlice({
          owners: {
            status: 'problem',
            candidates: [],
            problem: problemOf(result),
          },
        });
        return;
      }
      candidates.push(...result.value.candidates);
      const { nextCursor } = result.value;
      if (nextCursor === null) break;
      if (nextCursor === cursor) {
        setSlice({
          owners: {
            status: 'problem',
            candidates: [],
            problem: { reason: 'UNKNOWN', message: '' },
          },
        });
        return;
      }
      cursor = nextCursor;
    }
    setSlice({ owners: { status: 'ready', candidates, problem: null } });
  };

  const finishChange = async (
    request: LedgerViewChangeRequest,
    result: LedgerViewResult<LedgerViewReceipt>,
  ): Promise<void> => {
    unanswered.delete(request.entryId);
    const reason = result.status === 'ok' ? null : result.reason;
    const outcome: LedgerViewEntryChangeState =
      result.status === 'ok'
        ? IDLE_CHANGE
        : reason === 'REVISION_CONFLICT'
          ? { ...IDLE_CHANGE, notice: 'conflict' }
          : reason === 'TERMINAL_ENTRY'
            ? { ...IDLE_CHANGE, notice: 'closed' }
            : reason === 'OWNER_UNAVAILABLE'
              ? { ...IDLE_CHANGE, notice: 'owner_unavailable' }
              : {
                  saving: false,
                  request,
                  notice: 'failed',
                  message: problemOf(result).message,
                };
    const entryChanged =
      result.status === 'ok' ||
      outcome.notice === 'conflict' ||
      outcome.notice === 'closed';
    if (get().selectedEntryId !== request.entryId) {
      if (outcome.notice !== null) outcomes.set(request.entryId, outcome);
      if (entryChanged) await context.refreshList();
      return;
    }
    setSlice({ change: outcome });
    if (result.status === 'ok') {
      await Promise.all([
        context.reloadDetail(request.entryId),
        context.refreshList(),
      ]);
    } else if (entryChanged) {
      await Promise.all([
        context.rereadDetail(request.entryId),
        context.refreshList(),
      ]);
    } else if (outcome.notice === 'owner_unavailable') {
      await loadOwners();
    }
  };
  const sendChange = async (
    request: LedgerViewChangeRequest,
  ): Promise<void> => {
    const view = viewGeneration;
    unanswered.set(request.entryId, request);
    setSlice({
      change: { saving: true, request, notice: null, message: null },
    });
    let result: LedgerViewResult<LedgerViewReceipt>;
    try {
      result = await client.updateEntry({
        scope,
        requestKey: request.requestKey,
        params: {
          entryId: request.entryId,
          expectedRevision: request.expectedRevision,
          ...(request.status === undefined ? {} : { status: request.status }),
          ...(request.owner === undefined ? {} : { owner: request.owner }),
          ...(request.openChildren === undefined
            ? {}
            : { openChildren: request.openChildren }),
        },
      });
    } catch (error) {
      result = thrownResult(error);
    }
    if (view !== viewGeneration) return;
    await finishChange(request, result);
  };

  const checkClose = async (
    request: LedgerViewChangeRequest,
    parentEntryId: string | undefined,
  ): Promise<void> => {
    const status = request.status;
    if (status === undefined) return;
    const view = viewGeneration;
    unanswered.set(request.entryId, request);
    setSlice({
      change: { saving: true, request, notice: null, message: null },
    });
    const result = await readLedgerOpenDescendants(
      client,
      scope,
      request.entryId,
      parentEntryId,
    );
    if (view !== viewGeneration) return;
    if (result.status !== 'ok') {
      uncheckedClosures.set(request.requestKey, parentEntryId ?? null);
      await finishChange(request, result);
      return;
    }
    uncheckedClosures.delete(request.requestKey);
    const { count: openCount, lowerBound } = result.value;
    if (openCount === 0) {
      await sendChange(request);
      return;
    }
    unanswered.delete(request.entryId);
    pendingClose = request;
    setSlice((state) => ({
      closeIntent: {
        entryId: request.entryId,
        status,
        openCount,
        openCountIsLowerBound: lowerBound,
      },
      ...(state.selectedEntryId === request.entryId
        ? { change: IDLE_CHANGE }
        : {}),
    }));
  };

  const requestKeyFor = (
    draft: LedgerViewDraft,
    slot: LedgerDraftSlotState,
  ): string => {
    const { unconfirmed, requestKey } = slot;
    const params = serializedParams(draft);
    const sent = unconfirmed.find((send) => send.params === params);
    if (sent !== undefined) return sent.requestKey;
    return unconfirmed.some((send) => send.requestKey === requestKey)
      ? newRequestKey()
      : requestKey;
  };

  const updateDraftSlot = (
    slot: LedgerDraftSlot,
    patch: Partial<LedgerViewDraft>,
    keepSupersedes = false,
  ): void => {
    slot.update((current) => {
      const effectivePatch = keepSupersedes
        ? { ...patch, supersedes: current.draft.supersedes }
        : patch;
      const draft = applyLedgerDraftPatch(current.draft, effectivePatch);
      return {
        ...current,
        draft,
        requestKey: requestKeyFor(draft, current),
        problem: null,
      };
    });
  };

  const openSelectedEntry = (): LedgerEntry | null => {
    const { selectedEntryId, detail, change } = get();
    const entry = detail.view?.entry.entry ?? null;
    if (
      change.saving ||
      selectedEntryId === null ||
      detail.status !== 'ready' ||
      entry === null ||
      entry.entryId !== selectedEntryId ||
      isLedgerTerminalStatus(entry.status)
    ) {
      return null;
    }
    return entry;
  };

  const selectEntryIfNeeded = async (entryId: string): Promise<void> => {
    const state = get();
    const detailEntry = state.detail.view?.entry.entry;
    if (
      state.selectedEntryId !== entryId ||
      state.detail.status !== 'ready' ||
      detailEntry?.entryId !== entryId
    ) {
      await context.select(entryId, { keepDraft: true });
    }
  };

  const sendDraft = async (
    slot: LedgerDraftSlot,
    mayRefreshOwner: boolean,
  ): Promise<string | null> => {
    const currentSlot = slot.read();
    if (currentSlot === null || currentSlot.saving) return null;
    const { draft, requestKey } = currentSlot;
    if (!isLedgerDraftComplete(draft)) {
      slot.update((current) => ({
        ...current,
        problem: { reason: 'INVALID_INPUT', message: 'Add content.' },
      }));
      return null;
    }
    const view = viewGeneration;
    slot.update((current) => ({ ...current, saving: true, problem: null }));
    let result: LedgerViewResult<LedgerViewReceipt>;
    try {
      result = await client.addEntry({
        scope,
        requestKey,
        params: ledgerDraftAddParams(draft),
      });
    } catch (error) {
      result = thrownResult(error);
    }
    if (view !== viewGeneration) return null;
    if (result.status === 'ok') {
      const savedEntryId = result.value.entry.entryId;
      if (slot.correctionEntryId === null) {
        const { adoptedId } = get().composer;
        setSlice({
          composer: CLOSED_COMPOSER,
          savedAdopted:
            adoptedId === null ? null : { adoptedId, entryId: savedEntryId },
        });
      } else {
        removeCorrection(slot.correctionEntryId);
      }
      await context.refreshList(savedEntryId);
      return savedEntryId;
    }
    const problem = problemOf(result);
    slot.update((current) => ({
      ...current,
      saving: false,
      unconfirmed: current.unconfirmed.some(
        (send) => send.requestKey === requestKey,
      )
        ? current.unconfirmed
        : [
            ...current.unconfirmed,
            { requestKey, params: serializedParams(draft) },
          ],
      problem,
    }));
    if (problem.reason !== 'OWNER_UNAVAILABLE') return null;
    await loadOwners();
    if (view !== viewGeneration || !mayRefreshOwner) return null;
    const chosen = draft.owner;
    const current = slot.read()?.draft ?? null;
    const fresh =
      chosen === null
        ? undefined
        : get().owners.candidates.find(
            (candidate) =>
              candidate.actor.actorId === chosen.actor.actorId &&
              isSameLedgerPipelinePause(
                candidate.pipelineAgent,
                chosen.pipelineAgent,
              ),
          );
    if (
      fresh === undefined ||
      fresh.eligibilityToken === chosen?.eligibilityToken ||
      current === null ||
      current.owner?.actor.actorId !== fresh.actor.actorId
    ) {
      return null;
    }
    if (slot.correctionEntryId === null) {
      get().updateDraft({ owner: fresh });
    } else {
      get().updateCorrection(slot.correctionEntryId, { owner: fresh });
    }
    return sendDraft(slot, false);
  };

  const slice: LedgerViewWriteSlice = {
    composer: CLOSED_COMPOSER,
    corrections: EMPTY_LEDGER_VIEW_CORRECTIONS,
    owners: IDLE_OWNERS,
    change: IDLE_CHANGE,
    closeIntent: null,
    savedAdopted: null,
    startEntry: (): void => {
      setSlice((state) =>
        state.composer.draft === null
          ? {
              composer: {
                ...CLOSED_COMPOSER,
                draft: blankLedgerViewDraft('TASK'),
                shown: true,
                requestKey: newRequestKey(),
              },
            }
          : { composer: { ...state.composer, shown: true } },
      );
    },
    startCorrection: (entry): void => {
      if (get().corrections[entry.entryId] !== undefined) return;
      const type = isPublicType(entry.type) ? entry.type : 'OBSERVATION';
      setSlice((state) => ({
        corrections: {
          ...state.corrections,
          [entry.entryId]: {
            draft: {
              ...blankLedgerViewDraft(type),
              title: entry.title,
              supersedes: { entryId: entry.entryId, title: entry.title },
            },
            saving: false,
            requestKey: newRequestKey(),
            unconfirmed: [],
            problem: null,
          },
        },
      }));
    },
    updateCorrection: (entryId, patch): void => {
      const slot = createDraftSlot(entryId);
      const current = slot.read();
      if (current === null || current.saving) return;
      updateDraftSlot(slot, patch, true);
    },
    submitCorrection: (entryId): Promise<string | null> =>
      sendDraft(createDraftSlot(entryId), true),
    cancelCorrection: (entryId): void => {
      const correction = get().corrections[entryId];
      if (correction === undefined || correction.saving) return;
      removeCorrection(entryId);
    },
    adoptDraft: (draft, adoptedId): boolean => {
      if (get().composer.draft !== null) return false;
      setSlice({
        composer: {
          ...CLOSED_COMPOSER,
          draft,
          shown: true,
          requestKey: newRequestKey(),
          adoptedId,
        },
      });
      return true;
    },
    releaseDraft: (): LedgerViewDraft | null => {
      const { composer } = get();
      if (!ledgerDraftMovable(composer)) return null;
      setSlice({ composer: CLOSED_COMPOSER });
      return composer.draft;
    },
    updateDraft: (patch): void => {
      const current = composerSlot.read();
      if (current === null || current.saving) return;
      updateDraftSlot(composerSlot, patch);
    },
    hideDraft: (): void => {
      setSlice((state) => ({ composer: { ...state.composer, shown: false } }));
    },
    discardDraft: (): void => {
      if (get().composer.saving) return;
      setSlice({ composer: CLOSED_COMPOSER });
    },
    submitDraft: async (): Promise<void> => {
      await sendDraft(composerSlot, true);
    },
    loadOwners,
    changeStatus: async (status): Promise<void> => {
      const entry = openSelectedEntry();
      if (entry === null || entry.status === status) return;
      if (get().closeIntent !== null) {
        pendingClose = null;
        setSlice({ closeIntent: null });
      }
      const request: LedgerViewChangeRequest = {
        entryId: entry.entryId,
        requestKey: newRequestKey(),
        expectedRevision: entry.revision,
        status,
      };
      if (
        (entry.type === 'OPERATION' || entry.type === 'TASK') &&
        isLedgerTerminalStatus(status)
      ) {
        await checkClose(request, entry.parentEntryId);
      } else {
        await sendChange(request);
      }
    },
    resolveCloseIntent: async (choice): Promise<void> => {
      const request = pendingClose;
      pendingClose = null;
      setSlice({ closeIntent: null });
      if (choice === 'cancel' || request === null) return;
      await sendChange({ ...request, openChildren: choice });
    },
    assignOwner: async (owner): Promise<void> => {
      const entry = openSelectedEntry();
      if (entry === null) return;
      if (owner === null || owner.isSelf) {
        await sendChange({
          entryId: entry.entryId,
          requestKey: newRequestKey(),
          expectedRevision: entry.revision,
          owner: 'self',
        });
        return;
      }
      if (owner.actor.actorId === entry.owner.actorId) return;
      await sendChange({
        entryId: entry.entryId,
        requestKey: newRequestKey(),
        expectedRevision: entry.revision,
        owner: {
          actorId: owner.actor.actorId,
          eligibilityToken: owner.eligibilityToken,
        },
      });
    },
    changeStatusOf: async (entryId, status): Promise<void> => {
      await selectEntryIfNeeded(entryId);
      const selected = get();
      if (
        selected.selectedEntryId !== entryId ||
        selected.detail.status !== 'ready' ||
        selected.detail.view?.entry.entry.entryId !== entryId
      ) {
        return;
      }
      await get().changeStatus(status);
    },
    assignOwnerOf: async (entryId, owner): Promise<void> => {
      await selectEntryIfNeeded(entryId);
      const selected = get();
      if (
        selected.selectedEntryId !== entryId ||
        selected.detail.status !== 'ready' ||
        selected.detail.view?.entry.entry.entryId !== entryId
      ) {
        return;
      }
      await get().assignOwner(owner);
    },
    retryChange: async (): Promise<void> => {
      const { change } = get();
      if (
        change.saving ||
        change.notice !== 'failed' ||
        change.request === null
      ) {
        return;
      }
      const parentEntryId = uncheckedClosures.get(change.request.requestKey);
      if (parentEntryId !== undefined) {
        await checkClose(change.request, parentEntryId ?? undefined);
      } else {
        await sendChange(change.request);
      }
    },
    dismissChangeNotice: (): void => {
      setSlice((state) => (state.change.saving ? {} : { change: IDLE_CHANGE }));
    },
  };
  return {
    slice,
    changeFor: (entryId): LedgerViewEntryChangeState => {
      if (entryId === null) return IDLE_CHANGE;
      const request = unanswered.get(entryId);
      if (request !== undefined) {
        return { saving: true, request, notice: null, message: null };
      }
      const outcome = outcomes.get(entryId);
      outcomes.delete(entryId);
      return outcome ?? IDLE_CHANGE;
    },
    reset: (): void => {
      viewGeneration += 1;
      ownersGeneration += 1;
      unanswered.clear();
      pendingClose = null;
      uncheckedClosures.clear();
      outcomes.clear();
    },
  };
}
