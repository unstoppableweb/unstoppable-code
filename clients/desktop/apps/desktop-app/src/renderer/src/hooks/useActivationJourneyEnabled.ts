import { useCloudAccountAvailable } from '@/lib/cloud-account';

/**
 * Whether the activation-journey settings controls show. The journey's
 * campaigns are served by the hosted app, so a local-only build (no
 * `cloudAccount` capability) hides them: there the quiet-hours and
 * close-to-tray toggles would save while doing nothing, since main gates the
 * same behavior on the same build profile.
 */
export function useActivationJourneyEnabled(): boolean {
  return useCloudAccountAvailable();
}
