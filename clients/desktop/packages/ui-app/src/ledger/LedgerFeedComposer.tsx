'use client';

import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type JSX,
} from 'react';
import type { LedgerClient, LedgerFilePicker } from '@canopy/app-core';
import {
  ledgerDraftMovable,
  ledgerFeedDraft,
  type LedgerFeedComposerState,
  type LedgerFeedStore,
  type LedgerViewComposerState,
  type LedgerViewDraft,
  type LedgerViewOwnersState,
  type LedgerViewState,
  type LedgerViewStore,
  type LedgerViewStoreFor,
} from '@canopy/app-state';
import type {
  LedgerTaskViewScope,
  LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import {
  LedgerEntryForm,
  LedgerTargetPicker,
  type LedgerTargetOption,
} from '@canopy/ui-shared/components';
import {
  LedgerDraftFileSearch,
  LedgerDraftOperationPicker,
  LedgerDraftOwnerPicker,
} from './LedgerDraftFields';
import { ledgerSaveProblemText } from './ledger-write-copy';

export interface LedgerFeedScopeOption {
  readonly scope: LedgerTaskViewScope;
  readonly label: string;
  readonly project: string;
}

const IDLE_OWNERS: LedgerViewOwnersState = {
  status: 'idle',
  candidates: [],
  problem: null,
};

const NO_TASK_REASON = 'Choose a task first.';

function useViewSlice<Slice>(
  view: LedgerViewStore | null,
  select: (state: LedgerViewState) => Slice,
): Slice | null {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) =>
      view === null ? (): void => undefined : view.subscribe(onChange),
    [view],
  );
  return useSyncExternalStore(subscribe, () =>
    view === null ? null : select(view.getState()),
  );
}

function selectComposer(state: LedgerViewState): LedgerViewComposerState {
  return state.composer;
}

function selectOwners(state: LedgerViewState): LedgerViewOwnersState {
  return state.owners;
}

function useLedgerViewComposer(
  view: LedgerViewStore | null,
): LedgerViewComposerState | null {
  return useViewSlice(view, selectComposer);
}

export function useLedgerFeedDraft(
  store: LedgerFeedStore,
  composer: LedgerFeedComposerState,
  scopeStore: LedgerViewStoreFor,
): { readonly heldDraft: LedgerViewDraft | null; readonly composing: boolean } {
  const targetView =
    composer.scope === null ? null : scopeStore(composer.scope);
  const heldDraft = ledgerFeedDraft(
    composer,
    useLedgerViewComposer(targetView),
  );
  useLayoutEffect(() => {
    const { scope, draftId } = composer;
    if (!composer.shown || scope === null || targetView === null) return;
    if (heldDraft !== null) return;
    store.getState().closeEntry();
    const view = targetView.getState();
    const saved = view.savedAdopted;
    if (saved === null || saved.adoptedId !== draftId) return;
    void store.getState().showNewActivity();
  }, [store, composer, heldDraft, targetView]);
  return { heldDraft, composing: composer.shown && heldDraft !== null };
}

export interface LedgerFeedComposerProps {
  readonly store: LedgerFeedStore;
  readonly client: LedgerClient;
  readonly scopeStore: LedgerViewStoreFor;
  readonly scopeHasDraft: (scope: LedgerViewScope) => boolean;
  readonly addableScopes: readonly LedgerFeedScopeOption[];
  readonly files?: LedgerFilePicker;
}

interface FeedTargetFieldsProps {
  readonly store: LedgerFeedStore;
  readonly client: LedgerClient;
  readonly scopeStore: LedgerViewStoreFor;
  readonly scopeHasDraft: (scope: LedgerViewScope) => boolean;
  readonly addableScopes: readonly LedgerFeedScopeOption[];
  readonly composer: LedgerFeedComposerState;
  readonly draft: LedgerViewDraft;
  readonly view: LedgerViewStore | null;
  readonly owners: LedgerViewOwnersState;
  readonly saving: boolean;
  readonly movable: boolean;
  readonly onChange: (patch: Partial<LedgerViewDraft>) => void;
}

function FeedTargetFields({
  store,
  client,
  scopeStore,
  scopeHasDraft,
  addableScopes,
  composer,
  draft,
  view,
  owners,
  saving,
  movable,
  onChange,
}: FeedTargetFieldsProps): JSX.Element {
  const id = useId();
  const { projectId, scope } = composer;
  const projects = useMemo((): LedgerTargetOption[] => {
    const byId = new Map<string, LedgerTargetOption>();
    for (const option of addableScopes) {
      if (!byId.has(option.scope.projectId)) {
        byId.set(option.scope.projectId, {
          id: option.scope.projectId,
          label: option.project,
        });
      }
    }
    return [...byId.values()];
  }, [addableScopes]);
  const projectTasks = addableScopes.filter(
    (option) => option.scope.projectId === projectId,
  );
  const tasks = projectTasks.map((option): LedgerTargetOption => {
    const chosen = option.scope.worktreeId === scope?.worktreeId;
    return {
      id: option.scope.worktreeId,
      label: option.label,
      ...(!chosen &&
      scopeHasDraft(option.scope) &&
      scopeStore(option.scope).getState().composer.draft !== null
        ? { unavailable: 'Has a draft' }
        : {}),
    };
  });
  const moveBlocked =
    !movable && !saving
      ? { disabledReason: 'Save or cancel this draft before moving it.' }
      : {};
  return (
    <div data-testid="ledger-feed-target" className="flex flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`${id}-project-label`} className="text-xs fg-secondary">
          Project
        </span>
        <LedgerTargetPicker
          id={`${id}-project`}
          labelId={`${id}-project-label`}
          options={projects}
          value={projectId}
          placeholder="Choose a project"
          disabled={!movable}
          {...moveBlocked}
          onSelect={(next) => {
            store.getState().chooseProject(next, scopeStore);
          }}
          data-testid="ledger-feed-target-project"
        />
      </div>
      {draft.type === 'TASK' && scope !== null && (
        <LedgerDraftOperationPicker
          client={client}
          scope={scope}
          draft={draft}
          saving={saving}
          onChange={onChange}
        />
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`${id}-task-label`} className="text-xs fg-secondary">
          Task
        </span>
        <LedgerTargetPicker
          id={`${id}-task`}
          labelId={`${id}-task-label`}
          options={tasks}
          value={scope?.worktreeId ?? null}
          placeholder={
            projectId === null ? 'Choose a project first' : 'Choose a task'
          }
          disabled={projectId === null || !movable}
          {...moveBlocked}
          onSelect={(worktreeId) => {
            const option = projectTasks.find(
              (candidate) => candidate.scope.worktreeId === worktreeId,
            );
            if (option !== undefined) {
              store.getState().chooseTask(option.scope, scopeStore);
            }
          }}
          data-testid="ledger-feed-target-task"
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`${id}-owner`} className="text-xs fg-secondary">
          Owner
        </span>
        <LedgerDraftOwnerPicker
          labelId={`${id}-owner`}
          draft={draft}
          owners={owners}
          saving={saving}
          {...(view === null ? { disabledReason: NO_TASK_REASON } : {})}
          onOpen={() => {
            if (view !== null) void view.getState().loadOwners();
          }}
          onChange={onChange}
        />
      </div>
    </div>
  );
}

export function LedgerFeedComposer({
  store,
  client,
  scopeStore,
  scopeHasDraft,
  addableScopes,
  files,
}: LedgerFeedComposerProps): JSX.Element | null {
  const composer = store((state) => state.composer);
  const { scope } = composer;
  const view = scope === null ? null : scopeStore(scope);
  const viewComposer = useLedgerViewComposer(view);
  const viewOwners = useViewSlice(view, selectOwners);

  const draft = ledgerFeedDraft(composer, viewComposer);
  if (draft === null) return null;

  const saving = viewComposer?.saving ?? false;
  const problem = viewComposer?.problem ?? null;
  const onChange = (patch: Partial<LedgerViewDraft>): void => {
    const nextPatch =
      patch.type !== undefined && patch.type !== 'TASK'
        ? { ...patch, parent: null }
        : patch;
    if (view === null) store.getState().updateDraft(nextPatch);
    else view.getState().updateDraft(nextPatch);
  };

  return (
    <div className="flex flex-col gap-3">
      <LedgerEntryForm
        value={draft}
        correctionOf={null}
        saving={saving}
        problem={problem === null ? null : ledgerSaveProblemText(problem)}
        targetControl={
          <FeedTargetFields
            store={store}
            client={client}
            scopeStore={scopeStore}
            scopeHasDraft={scopeHasDraft}
            addableScopes={addableScopes}
            composer={composer}
            draft={draft}
            view={view}
            owners={viewOwners ?? IDLE_OWNERS}
            saving={saving}
            movable={viewComposer === null || ledgerDraftMovable(viewComposer)}
            onChange={onChange}
          />
        }
        saveBlockedReason={view === null ? NO_TASK_REASON : null}
        fileSearch={
          files === undefined || scope === null ? undefined : (
            <LedgerDraftFileSearch
              files={files}
              scope={scope}
              draft={draft}
              saving={saving}
              onChange={onChange}
            />
          )
        }
        onChange={onChange}
        onSave={() => {
          if (view !== null) void view.getState().submitDraft();
        }}
        onDiscard={() => {
          if (saving) return;
          store.getState().closeEntry();
          view?.getState().discardDraft();
        }}
      />
    </div>
  );
}
