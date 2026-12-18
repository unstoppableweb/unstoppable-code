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
import { useCreateSkillFromSuggestion } from '@/lib/createSkillFromSuggestion';
import {
  forgetAcknowledgedSkillSuggestionResolutions,
  reportSkillSuggestionResolution,
  useBannerResolutionIntent,
} from '@/stores/skillSuggestionStore';

interface SkillSuggestionBannerHostProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** Hidden while a turn streams; a hidden banner is never reported shown. */
  streaming: boolean;
  /** Whether this composer is actually on screen (not a background mount). */
  isComposerVisible: () => boolean;
}

/**
 * Offers to turn a request the user keeps repeating into a skill (CAN-385).
 *
 * Main matches the turn, applies the throttles and owns the pending entry;
 * this host reads it for the chat and reports `shown` only once the banner is
 * really on screen, so a streaming or background composer never spends one
 * of the suggestion's shows.
 *
 * It also takes part in one-at-a-time suggestions (CAN-4343): it claims the
 * shared slot only while visible in an on-screen composer and renders only
 * while the claim is active. It stays in the composer, an explicit temporary
 * deviation from the corner placement for event-driven offers; see
 * `docs/in-app-suggestions.md`.
 */
export function SkillSuggestionBannerHost({
  projectId,
  worktreeId,
  chatId,
  streaming,
  isComposerVisible,
}: SkillSuggestionBannerHostProps): JSX.Element | null {
  // Suggestions come from the local runtime's skill scans.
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

  // Read the chat's pending suggestion, and re-read whenever main says it
  // moved. Events without an origin (scans, modal resolutions) apply to all.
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
      // Global changes include membership loss. Retire the actionable
      // snapshot immediately, even when the replacement read stalls.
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

  // A composer mounted behind another page becomes visible without any of
  // this host's inputs changing, so the check runs after every render.
  const [composerShown, setComposerShown] = useState(false);
  useEffect(() => {
    const shown = visible && isComposerVisible();
    if (shown !== composerShown) setComposerShown(shown);
  });
  // The chat's one-notice slot first, the shared suggestion slot second: an
  // offer waiting behind another composer notice claims nothing and isn't
  // reported shown. One the shared slot refuses lets go of the composer slot
  // until the next suggestion, so it never holds that slot empty.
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

  // `report` sends each resolution once.
  useEffect(() => {
    if (!pending || !onScreen) return;
    confirmShown();
    if (pendingState === 'pending') report(pending, 'shown');
  }, [pending, onScreen, pendingState, report, confirmShown]);

  if (!pending || !onScreen) return null;

  const { suggestion } = pending;
  return (
    // Its own claim above holds its place, so the notice doesn't register.
    <ComposerNoticeClaimed>
      <SkillSuggestionBanner
        count={suggestion.occurrenceCount}
        kind={suggestion.kind}
        chainSkills={suggestion.chainSkills}
        busy={create.pendingId !== null}
        onCreate={() => {
          create.start(suggestion, () => report(pending, 'accepted'));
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
