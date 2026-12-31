import type { BrowserJavaScriptDialog } from '@canopy/execution-engine/types/browser';
import type { NodeIdentity, RegisteredFrame } from '../frames/frame-registry';

export function sameDocumentUrl(a: string, b: string): boolean {
  const strip = (url: string): string => {
    const hash = url.indexOf('#');
    return hash < 0 ? url : url.slice(0, hash);
  };
  return strip(a) === strip(b);
}

export function dialogFromTargetDocument(
  dialog: Pick<BrowserJavaScriptDialog, 'url'> & { frameId?: string },
  target: NodeIdentity,
  frameUrl: string | undefined,
  current: RegisteredFrame | undefined,
): boolean {
  return (
    frameUrl !== undefined &&
    dialog.frameId === target.frameId &&
    current?.sessionId === target.sessionId &&
    current.loaderId === target.loaderId &&
    current.url === frameUrl &&
    sameDocumentUrl(dialog.url, frameUrl)
  );
}
