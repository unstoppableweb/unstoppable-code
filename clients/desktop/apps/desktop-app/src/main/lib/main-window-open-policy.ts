import type { HandlerDetails, WindowOpenHandlerResponse } from 'electron';

export const SAFE_EXTERNAL_URL_SCHEMES: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'mailto:',
]);

export function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return SAFE_EXTERNAL_URL_SCHEMES.has(parsed.protocol);
  } catch {
    return false;
  }
}

export interface MainWindowOpenPolicyWindow {
  isDestroyed(): boolean;
  readonly webContents: {
    readonly id: number;
    getZoomFactor(): number;
  };
}

export type MainWindowExternalNavigation =
  | { kind: 'open-external'; url: string }
  | { kind: 'route-app-link'; url: string };

export interface MainWindowOpenDecision {
  response: WindowOpenHandlerResponse;
  externalNavigation: MainWindowExternalNavigation | null;
}

export interface MainWindowOpenPolicyDeps<
  TWindow extends MainWindowOpenPolicyWindow,
  TSlot,
> {
  layerOpenerWindow: TWindow;
  currentMainWindow: TWindow | null;
  decideOverlayLayerWindowOpen: (
    details: Pick<HandlerDetails, 'url' | 'frameName'>,
    sourceWebContentsId: number,
    openerWebContentsId: number,
  ) => TSlot | null;
  createOverlayLayerWindowOpenResponse: (
    openerWindow: TWindow,
    slot: TSlot,
  ) => WindowOpenHandlerResponse;
  decidePanelAuxWindowOpen: (
    details: Pick<HandlerDetails, 'url' | 'frameName'>,
    sourceWebContentsId?: number,
    mainWindowWebContentsId?: number,
    options?: { zoomFactor?: number },
  ) => WindowOpenHandlerResponse | null;
  isOpenExternallyClick: (
    details: Pick<HandlerDetails, 'disposition'>,
  ) => boolean;
}

export function decideMainWindowOpenAction<
  TWindow extends MainWindowOpenPolicyWindow,
  TSlot,
>(
  details: Pick<HandlerDetails, 'url' | 'frameName' | 'disposition'>,
  deps: MainWindowOpenPolicyDeps<TWindow, TSlot>,
): MainWindowOpenDecision {
  const openerWindow = deps.currentMainWindow;
  if (openerWindow === deps.layerOpenerWindow && !openerWindow.isDestroyed()) {
    const slot = deps.decideOverlayLayerWindowOpen(
      details,
      deps.layerOpenerWindow.webContents.id,
      openerWindow.webContents.id,
    );
    if (slot !== null) {
      return {
        response: deps.createOverlayLayerWindowOpenResponse(openerWindow, slot),
        externalNavigation: null,
      };
    }
  }

  const auxWebContentsId = openerWindow?.webContents.id;
  const auxDecision = deps.decidePanelAuxWindowOpen(
    details,
    auxWebContentsId,
    auxWebContentsId,
    { zoomFactor: openerWindow?.webContents.getZoomFactor() },
  );
  if (auxDecision) {
    return { response: auxDecision, externalNavigation: null };
  }

  if (isSafeExternalUrl(details.url)) {
    return {
      response: { action: 'deny' },
      externalNavigation: deps.isOpenExternallyClick(details)
        ? { kind: 'open-external', url: details.url }
        : { kind: 'route-app-link', url: details.url },
    };
  }

  return { response: { action: 'deny' }, externalNavigation: null };
}
