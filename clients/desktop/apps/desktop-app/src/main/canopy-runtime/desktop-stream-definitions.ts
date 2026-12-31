import {
  CANOPY_STREAM_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_STREAM_DEFINITIONS,
  CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS,
  composeCanopyStreamRegistries,
} from '@canopy/protocol/canopy-core';

/** The desktop dispatcher's streams: the composed registry plus the feature flag events (CAN-4181) and hook run events (CAN-3166). */
export const DESKTOP_STREAM_DEFINITIONS = composeCanopyStreamRegistries(
  CANOPY_STREAM_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_STREAM_DEFINITIONS,
  // CAN-10120: a live-share viewer's live chat changes, in process until the
  // agent-host flip (main-op ratchet exception).
  CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS,
);
export type DesktopStreamDefinitions = typeof DESKTOP_STREAM_DEFINITIONS;
