'use client';

import { useEffect, useRef } from 'react';
import type {
  CloudVoiceFallbackReason,
  ReadAloudNotice,
} from '@canopy/app-core/client';
import { useVoiceFeatures } from './use-voice-features';

export interface ReadAloudNoticeToast {
  readonly message: string;
}

const FALLBACK_MESSAGES: Readonly<Record<CloudVoiceFallbackReason, string>> = {
  unfunded: 'No credits. Reading with the Standard voice.',
  policy_blocked:
    "Your organization doesn't allow this voice. Reading with the Standard voice.",
  payer_unknown:
    "Couldn't check who pays for this chat. Reading with the Standard voice.",
  unavailable:
    "Couldn't reach the voice service. Reading with the Standard voice.",
};

export function readAloudNoticeToast(
  notice: ReadAloudNotice,
): ReadAloudNoticeToast {
  return { message: FALLBACK_MESSAGES[notice.reason] };
}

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
