import { createContext } from 'react';
import type { ReplaySurfacePrivacy } from '@canopy/desktop-instrumentation/posthog-replay-surfaces';

export const SettingsReplayPrivacyContext =
  createContext<ReplaySurfacePrivacy>('blocked');
