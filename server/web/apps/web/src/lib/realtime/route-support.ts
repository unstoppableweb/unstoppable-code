// ---------------------------------------------------------------------------
// Real-time route gating (CAN-387).
//
// The SSE endpoints ship flag-gated and return 404 until the edge config lands
// (Kong `response_buffering=false` + Fastly pass — CAN-486). Until then the
// stream connects but delivers nothing through Fastly→Kong, so the endpoint
// stays off in deployed environments and is enabled only for local pod-to-pod
// validation.
//
// This is a server-side env kill-switch (default OFF), intentionally NOT a new
// LaunchDarkly client-visible flag: adding one of those requires explicit
// product sign-off on both default cases (see CLAUDE.md feature-flag rules),
// which the transport-only PR does not need.
// ---------------------------------------------------------------------------

/** Whether the real-time SSE endpoints are enabled in this environment. */
export function isRealtimeStreamEnabled(): boolean {
  return process.env.CANOPY_REALTIME_STREAM_ENABLED === 'true';
}
