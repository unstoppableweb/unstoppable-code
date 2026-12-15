'use client';

import { useEffect, useRef } from 'react';
import type {
  CloudVoiceFallbackReason,
  ReadAloudNotice,
} from '@canopy/app-core/client';
import { useVoiceFeatures } from './use-voice-features';

/** A read aloud notice as the host's toast stack shows it, as a warning. */
export interface ReadAloudNoticeToast {
  readonly message: string;
}

const FALLBACK_MESSAGES: Readonly<Record<CloudVoiceFallbackReason, string>> = {
  unfunded: 'No credits. Reading with the Standard voice.',
  policy_blocked:
    "Your organization doesn't allow this voice. Reading with the Standard voice.",
  // Also a rate limit or a refused owner claim: the voice service said no.
  unavailable:
    "Couldn't reach the voice service. Reading with the Standard voice.",
};

/** The toast for one read aloud notice. */
export function readAloudNoticeToast(
  notice: ReadAloudNotice,
): ReadAloudNoticeToast {
  return { message: FALLBACK_MESSAGES[notice.reason] };
}

/**
 * Shows each read aloud notice through `show`, the host's toast stack. The
 * host sends at most one per read aloud; hosts whose read aloud sends none
 * subscribe to nothing.
 */
export function useReadAloudNotices(
  show: (toast: ReadAloudNoticeToast) => void,
): void {
  const voice = useVoiceFeatures();
  const showRef = useRef(show);
  useEffect(() => {
    showRef.current = show;
  }, [show]);
  useEffect(() => {
    const readAloud = voice?.readAloud;
    if (!readAloud?.onNotice) return undefined;
    return readAloud.onNotice((notice) =>
      showRef.current(readAloudNoticeToast(notice)),
    );
  }, [voice]);
}
