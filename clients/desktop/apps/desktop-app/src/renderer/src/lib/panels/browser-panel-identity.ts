export const RECOVERY_BROWSER_ID = 'browser-hydration-recovery';

export function isRecoveryBrowserId(browserId: string): boolean {
  return browserId === RECOVERY_BROWSER_ID;
}

export function browserPanelIdFor(browserId: string): string {
  return `panel-browser-${browserId}`;
}
