export function isActivityStatesPageEnabled(): boolean {
  if (__CANOPY_E2E__) return true;
  return window.devInfo?.isDev === true;
}
