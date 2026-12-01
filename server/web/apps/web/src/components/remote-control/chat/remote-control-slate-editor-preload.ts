/**
 * Fetch the composer's editor chunk ahead of the composer, so the editor is
 * ready when the composer first renders and the island fallback in
 * `remote-control-composer-editor.tsx` is rarely seen. Safe to call repeatedly: the
 * module loader dedupes. A failure is left to the composer's own load.
 */
export function preloadRemoteControlSlateEditor(): void {
  void import('./remote-control-slate-editor').catch((): void => undefined);
}
