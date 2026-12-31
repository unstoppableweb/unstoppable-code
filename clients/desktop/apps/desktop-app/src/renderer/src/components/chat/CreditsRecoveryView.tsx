import { useEffect, type MutableRefObject } from 'react';
import {
  trackCreditsRecoveryView,
  type CreditsRecoverySurface,
  type CreditsRecoveryTrigger,
} from '@/lib/creditsRecoveryTelemetry';

export interface CreditsRecoveryViewProps {
  surface: CreditsRecoverySurface;
  trigger: CreditsRecoveryTrigger;
  dedupeKey: string;
  shownRef?: MutableRefObject<boolean>;
}

export function CreditsRecoveryView({
  surface,
  trigger,
  dedupeKey,
  shownRef,
}: CreditsRecoveryViewProps): null {
  useEffect(() => {
    trackCreditsRecoveryView({ surface, trigger, dedupeKey });
    if (!shownRef) return undefined;
    shownRef.current = true;
    return (): void => {
      shownRef.current = false;
    };
  }, [surface, trigger, dedupeKey, shownRef]);
  return null;
}
