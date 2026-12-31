import { useCallback, useEffect, useState, type JSX } from 'react';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { SkillSuggestionBanner } from '@canopy/ui-app';
import {
  ComposerNoticeClaimed,
  useComposerNoticeRankedSlot,
} from '@canopy/ui-shared/components';
import { useSuggestionClaim } from '@canopy/ui-app/suggestions';
import type {
  PendingSkillSuggestion,
  SkillSuggestionResolution,
} from '@canopy/desktop-shared/lib/skill-suggestions';
import {
  CREATE_SKILL_FROM_SUGGESTION_ERROR,
  useCreateSkillFromSuggestion,
} from '@/lib/createSkillFromSuggestion';
import {
  chatFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import {
  forgetAcknowledgedSkillSuggestionResolutions,
  reportSkillSuggestionResolution,
  useBannerResolutionIntent,
} from '@/stores/skillSuggestionStore';

interface SkillSuggestionBannerHostProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  streaming: boolean;
  isComposerVisible: () => boolean;
}

export function SkillSuggestionBannerHost({
  projectId,
  worktreeId,
  chatId,
  streaming,
  isComposerVisible,
}: SkillSuggestionBannerHostProps): JSX.Element | null {
  const { localExecution } = useScopeCapabilities({ projectId });
  const suggestionsEnabled = localExecution === true;
  const originKey = JSON.stringify([projectId, worktreeId, chatId]);
  const [snapshot, setSnapshot] = useState<{
    originKey: string;
    pending: PendingSkillSuggestion | null;
  } | null>(null);
  const pending = snapshot?.originKey === originKey ? snapshot.pending : null;
  const resolutionIntent = useBannerResolutionIntent(pending?.id ?? null);
  const create = useCreateSkillFromSuggestion();

  useEffect(() => {
    if (!suggestionsEnabled) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    let sequence = 0;
    const origin = { projectId, worktreeId, chatId };
    const load = (): void => {
      const currentSequence = ++sequence;
      window.skillSuggestions
        .getPending(origin)
        .then((result) => {
          if (cancelled || currentSequence !== sequence) return;
          if (result.success)
            forgetAcknowledgedSkillSuggestionResolutions(
              origin,
              result.data?.id ?? null,
            );
          setSnapshot({
            originKey,
            pending: result.success ? (result.data ?? null) : null,
          });
        })
        .catch(() => {
          if (!cancelled && currentSequence === sequence)
            setSnapshot({ originKey, pending: null });
        });
    };
    setSnapshot(null);
    load();
    const unsubscribe = window.skillSuggestions.onChanged((changed) => {
      const target = changed.origin;
      if (!target) setSnapshot(null);
      if (
        !target ||
        (target.projectId === projectId &&
          target.worktreeId === worktreeId &&
          target.chatId === chatId)
      )
        load();
    });
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, [chatId, suggestionsEnabled, originKey, projectId, worktreeId]);

  const report = useCallback(
    (
      current: PendingSkillSuggestion,
      resolution: SkillSuggestionResolution,
    ) => {
      reportSkillSuggestionResolution({
        source: 'banner',
        projectId,
        worktreeId,
        chatId,
        pendingId: current.id,
        suggestionId: current.suggestion.id,
        resolution,
      });
    },
    [projectId, worktreeId, chatId],
  );

  const locallySettled =
    resolutionIntent !== undefined && resolutionIntent !== 'shown';
  const visible =
    suggestionsEnabled && pending !== null && !streaming && !locallySettled;
  const pendingState = pending?.state ?? null;

  const [composerShown, setComposerShown] = useState(false);
  useEffect(() => {
    const shown = visible && isComposerVisible();
    if (shown !== composerShown) setComposerShown(shown);
  });
  const [composerSlotReleasedFor, setComposerSlotReleasedFor] = useState<
    string | null
  >(null);
  const composerSlot = useComposerNoticeRankedSlot(
    visible &&
      composerShown &&
      pending !== null &&
      composerSlotReleasedFor !== pending.id,
    { label: 'skill-suggestion-banner' },
  );
  const slotShown = composerSlot === 'shown';
  const claim = useSuggestionClaim(
    'skill-suggestion',
    visible && composerShown && slotShown,
    pending?.id,
  );
  const sharedRefused = slotShown && claim.status === 'refused';
  const pendingId = pending?.id ?? null;
  useEffect(() => {
    if (sharedRefused && pendingId !== null)
      setComposerSlotReleasedFor(pendingId);
  }, [sharedRefused, pendingId]);
  const onScreen = visible && composerShown && slotShown && claim.allowed;
  const confirmShown = claim.confirmShown;

  useEffect(() => {
    if (!pending || !onScreen) return;
    confirmShown();
    if (pendingState === 'pending') report(pending, 'shown');
  }, [pending, onScreen, pendingState, report, confirmShown]);

  if (!pending || !onScreen) return null;

  const { suggestion } = pending;
  return (
    <ComposerNoticeClaimed>
      <SkillSuggestionBanner
        count={suggestion.occurrenceCount}
        kind={suggestion.kind}
        chainSkills={suggestion.chainSkills}
        busy={create.pendingId !== null}
        onCreate={() => {
          const start = (): Promise<void> =>
            create.start(
              suggestion,
              () => report(pending, 'accepted'),
              (error) =>
                raiseActionFailure(
                  chatFailurePlace({ projectId, worktreeId, chatId }),
                  {
                    source: 'chat-create-skill',
                    message: CREATE_SKILL_FROM_SUGGESTION_ERROR,
                    caught: error,
                    retry: start,
                  },
                ),
            );
          void start();
        }}
        onDismiss={() => report(pending, 'dismissed')}
        {...(claim.gated
          ? {
              onDismissForever: () => {
                claim.dismiss();
                report(pending, 'dismissed');
              },
            }
          : {})}
      />
    </ComposerNoticeClaimed>
  );
}
