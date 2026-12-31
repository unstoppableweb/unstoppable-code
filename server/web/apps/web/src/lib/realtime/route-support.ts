export function isRealtimeStreamEnabled(): boolean {
  const value = process.env.CANOPY_REALTIME_STREAM_ENABLED?.trim();
  return !value || !/^(?:0|false|no|off)$/i.test(value);
}
