// ---------------------------------------------------------------------------
// Real-time route gating (CAN-387).
//
// The SSE endpoints answer 404 while the switch is off. They need the edge
// config (Kong `response_buffering=false` + Fastly pass, CAN-486), which has
// landed.
//
// This is a server-side env kill-switch, on unless set off (CAN-6924): web
// /chat reads and writes its cloud chats only over the web core connection,
// whose replies arrive on these streams. It is intentionally NOT a
// LaunchDarkly client-visible flag.
// ---------------------------------------------------------------------------

/** Whether the real-time SSE endpoints are enabled in this environment. */
export function isRealtimeStreamEnabled(): boolean {
  const value = process.env.CANOPY_REALTIME_STREAM_ENABLED?.trim();
  return !value || !/^(?:0|false|no|off)$/i.test(value);
}
