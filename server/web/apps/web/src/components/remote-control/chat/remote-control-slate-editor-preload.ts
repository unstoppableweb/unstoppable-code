export function preloadRemoteControlSlateEditor(): void {
  void import('./remote-control-slate-editor').catch((): void => undefined);
}
