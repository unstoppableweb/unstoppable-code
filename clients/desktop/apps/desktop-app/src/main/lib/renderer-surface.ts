import type { WebContents } from 'electron';
import { redirectIpcSends } from './web-contents-send';

export interface RendererSurfaceWindow {
  isDestroyed(): boolean;
  readonly webContents: WebContents;
}

const hostedRenderers = new WeakMap<object, () => WebContents | null>();

export function hostRendererInView(
  windowContents: WebContents,
  renderer: () => WebContents | null,
): () => void {
  hostedRenderers.set(windowContents, renderer);
  const removeRedirect = redirectIpcSends(windowContents, renderer);
  return (): void => {
    removeRedirect();
    if (hostedRenderers.get(windowContents) === renderer) {
      hostedRenderers.delete(windowContents);
    }
  };
}

export function rendererContentsOf<Contents extends object>(
  contents: Contents,
): Contents | WebContents {
  return hostedRenderers.get(contents)?.() ?? contents;
}
