'use client';

import type { JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { LedgerFilePicker } from '@canopy/app-core';
import type { LedgerViewDraft, LedgerViewStore } from '@canopy/app-state';
import { isLedgerTaskViewScope } from '@canopy/protocol/ledger-view';
import { LedgerEntryForm } from '@canopy/ui-shared/components';
import {
  LedgerDraftFileSearch,
  LedgerDraftOwnerPicker,
} from './LedgerDraftFields';
import { ledgerSaveProblemText } from './ledger-write-copy';

export interface LedgerComposerProps {
  readonly store: LedgerViewStore;
  readonly files?: LedgerFilePicker;
  readonly correctionOf?: string;
  readonly autoFocusContent?: boolean;
  readonly onSaved?: (entryId: string) => void;
}

export function LedgerComposer({
  store,
  files,
  correctionOf,
  autoFocusContent,
  onSaved,
}: LedgerComposerProps): JSX.Element | null {
  const { scope, draft, saving, problem, owners } = store(
    useShallow((state) => {
      if (correctionOf === undefined) {
        const { composer } = state;
        return {
          scope: state.scope,
          draft: composer.draft,
          saving: composer.saving,
          problem: composer.problem,
          owners: state.owners,
        };
      }
      const correction = state.corrections[correctionOf] ?? null;
      return {
        scope: state.scope,
        draft: correction?.draft ?? null,
        saving: correction?.saving ?? false,
        problem: correction?.problem ?? null,
        owners: state.owners,
      };
    }),
  );

  if (draft === null) return null;
  const onChange = (patch: Partial<LedgerViewDraft>): void => {
    if (correctionOf === undefined) store.getState().updateDraft(patch);
    else store.getState().updateCorrection(correctionOf, patch);
  };
  return (
    <LedgerEntryForm
      value={draft}
      correctionOf={draft.supersedes}
      {...(autoFocusContent === undefined ? {} : { autoFocusContent })}
      saving={saving}
      problem={problem === null ? null : ledgerSaveProblemText(problem)}
      ownerControl={(labelId) => (
        <LedgerDraftOwnerPicker
          labelId={labelId}
          draft={draft}
          owners={owners}
          saving={saving}
          onOpen={() => void store.getState().loadOwners()}
          onChange={onChange}
        />
      )}
      referencesFiles={isLedgerTaskViewScope(scope)}
      fileSearch={
        files === undefined || !isLedgerTaskViewScope(scope) ? undefined : (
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
        if (correctionOf === undefined) {
          void store.getState().submitDraft();
        } else {
          void store
            .getState()
            .submitCorrection(correctionOf)
            .then((savedId) => {
              if (savedId !== null) onSaved?.(savedId);
            });
        }
      }}
      onDiscard={() => {
        if (correctionOf === undefined) store.getState().discardDraft();
        else store.getState().cancelCorrection(correctionOf);
      }}
    />
  );
}
