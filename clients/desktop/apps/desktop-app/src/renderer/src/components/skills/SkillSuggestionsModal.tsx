import { useMemo, useState, type JSX } from 'react';
import {
  SKILL_SUGGESTION_COPY,
  SkillSuggestionsList,
  type SkillSuggestionListItem,
} from '@canopy/ui-app';
import { DialogModal, ErrorBanner } from '@canopy/ui-shared/components';
import {
  SKILL_SUGGESTION_MODAL_SOURCE,
  type SkillSuggestion,
} from '@canopy/desktop-shared/lib/skill-suggestions';
import {
  CREATE_SKILL_FROM_SUGGESTION_ERROR,
  useCreateSkillFromSuggestion,
} from '@/lib/createSkillFromSuggestion';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  failureDetails,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import {
  reportSkillSuggestionResolution,
  useOpenSkillSuggestions,
  useSkillSuggestionStore,
} from '@/stores/skillSuggestionStore';

function toListItem(suggestion: SkillSuggestion): SkillSuggestionListItem {
  return {
    id: suggestion.id,
    kind: suggestion.kind,
    title: suggestion.title,
    summary: suggestion.summary,
    occurrenceCount: suggestion.occurrenceCount,
    chainSkills: suggestion.chainSkills,
    examples: suggestion.isPrivate ? [] : suggestion.examples,
    ownerLabel: suggestion.ownerLabel,
    lastSeenAt: suggestion.lastSeenAt,
  };
}

export function SkillSuggestionsModal(): JSX.Element | null {
  const open = useSkillSuggestionStore((state) => state.modalOpen);
  const setOpen = useSkillSuggestionStore((state) => state.setModalOpen);
  const suggestions = useOpenSkillSuggestions(open);
  const create = useCreateSkillFromSuggestion();
  const [error, setError] = useState('');
  const byId = useMemo(
    () => new Map((suggestions ?? []).map((s) => [s.id, s])),
    [suggestions],
  );
  const items = useMemo(
    () => (suggestions ?? []).map(toListItem),
    [suggestions],
  );
  const busyIds = useMemo(
    () => new Set(create.pendingId ? [create.pendingId] : []),
    [create.pendingId],
  );

  if (!open) return null;

  const close = (): void => {
    setError('');
    setOpen(false);
  };
  const accept = (suggestion: SkillSuggestion): Promise<void> =>
    create.start(
      suggestion,
      () => {
        reportSkillSuggestionResolution({
          source: SKILL_SUGGESTION_MODAL_SOURCE,
          suggestionId: suggestion.id,
          resolution: 'accepted',
        });
        close();
      },
      (caught) => {
        if (!useSkillSuggestionStore.getState().modalOpen) {
          raiseActionFailure('page:customize', {
            source: 'skill-suggestions-create',
            message: CREATE_SKILL_FROM_SUGGESTION_ERROR,
            ...failureDetails(caught),
            retry: () => accept(suggestion),
          });
          return;
        }
        reportClientAppError(caught, { source: 'skill-suggestions-create' });
        setError(CREATE_SKILL_FROM_SUGGESTION_ERROR);
      },
    );
  return (
    <DialogModal
      onClose={close}
      title={SKILL_SUGGESTION_COPY.modalTitle}
      maxWidth="xl"
      headerBorder={false}
      dataTestId="skill-suggestions-modal"
    >
      <div className="">
        <ErrorBanner
          errorSource="skill-suggestions-create"
          error={error}
          errorRecordingDisabled
        />
        {suggestions === null ? null : (
          <SkillSuggestionsList
            suggestions={items}
            busyIds={busyIds}
            onCreate={(id) => {
              const suggestion = byId.get(id);
              if (!suggestion) return;
              setError('');
              void accept(suggestion);
            }}
            onDismiss={(id) => {
              reportSkillSuggestionResolution({
                source: SKILL_SUGGESTION_MODAL_SOURCE,
                suggestionId: id,
                resolution: 'dismissed',
              });
            }}
          />
        )}
      </div>
    </DialogModal>
  );
}
