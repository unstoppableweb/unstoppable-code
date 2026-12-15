import type { AppLinkRendererTarget } from '../browser/app-link-router';

export interface WebLinkDeliveryWindow<
  TSender extends { isDestroyed(): boolean } = AppLinkRendererTarget,
> {
  isDestroyed(): boolean;
  webContents: TSender;
}

export interface WebLinkDeliveryDeps<
  TSender extends { isDestroyed(): boolean } = AppLinkRendererTarget,
> {
  consumeExternalOpenLoopGuard: (url: string) => Promise<boolean | null>;
  getMainWindow: () => WebLinkDeliveryWindow<TSender> | null;
  isMainWindowRendererReady: () => boolean;
  focusMainWindow: () => void;
  routeAppLink: (args: {
    url: string;
    sender: TSender;
    source: 'system-default';
  }) => Promise<unknown>;
}

export async function deliverWebLink<
  TSender extends { isDestroyed(): boolean } = AppLinkRendererTarget,
>(url: string, deps: WebLinkDeliveryDeps<TSender>): Promise<boolean> {
  const guardedDelivery = await deps.consumeExternalOpenLoopGuard(url);
  if (guardedDelivery !== null) return guardedDelivery;
  const window = deps.getMainWindow();
  if (
    !deps.isMainWindowRendererReady() ||
    !window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
  ) {
    return false;
  }
  deps.focusMainWindow();
  try {
    await deps.routeAppLink({
      url,
      sender: window.webContents,
      source: 'system-default',
    });
    return true;
  } catch {
    return false;
  }
}
