import {
  WebContentsView,
  type BrowserWindow,
  type HandlerDetails,
  type WebContents,
} from 'electron';
import { parseOverlayLayerFrameName } from '@canopy/desktop-shared/lib/overlay-layer';
import type {
  OverlayLayerFocusRequest,
  OverlayLayerFollow,
  OverlayLayerRect,
  OverlayLayerSetBoundsRequest,
  OverlayLayerSlot,
} from '@canopy/desktop-shared/types';
import { attachInputGuardsToContents } from '../menu';
import { cssRectToWindowDips, registerUiZoomContents } from '../lib/ui-zoom';
import {
  isOpenExternallyClick,
  openExternalGuarded,
} from '../lib/open-external';
import { isElectronWebContents } from '../lib/electron-web-contents';
import { registerIpcSurface } from '../lib/web-contents-send';

const SAFE_EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const OVERLAY_LAYER_BACKGROUND = '#00000000';

export interface OverlayLayerHostOptions {
  readonly routeAppLink: (url: string) => Promise<unknown>;
  readonly onLayerAttached: (window: BrowserWindow) => void;
}

interface LayerRecord {
  readonly window: BrowserWindow;
  readonly opener: WebContents;
  readonly slot: OverlayLayerSlot;
  readonly view: WebContentsView;
  readonly contents: WebContents;
  readonly onWillNavigate: (
    details: Electron.Event<Electron.WebContentsWillNavigateEventParams>,
  ) => void;
  readonly onWillFrameNavigate: (
    details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
  ) => void;
  readonly onDestroyed: () => void;
  readonly onBeforeMouseEvent: (
    event: Electron.Event,
    mouse: Electron.MouseInputEvent,
  ) => void;
  unregisterZoom: () => void;
  bounds: OverlayLayerRect | null;
  follow: OverlayLayerFollow | null;
  zoomFactor: number;
  disposed: boolean;
}

const WINDOW_RESIZE_ACTIVE_MS = 400;

interface WindowFollowState {
  resizedAt: number;
  viewportTracksWindow: boolean;
}

export function followedOverlayBounds(
  bounds: OverlayLayerRect,
  follow: OverlayLayerFollow,
  viewport: { width: number; height: number },
): OverlayLayerRect {
  const dx = viewport.width - follow.viewport.width;
  const dy = viewport.height - follow.viewport.height;
  if (dx === 0 && dy === 0) return bounds;
  const { edges } = follow;
  const left = bounds.x + (edges.left === 'end' ? dx : 0);
  const right = bounds.x + bounds.width + (edges.right === 'end' ? dx : 0);
  const top = bounds.y + (edges.top === 'end' ? dy : 0);
  const bottom = bounds.y + bounds.height + (edges.bottom === 'end' ? dy : 0);
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function isAllowedOverlayNavigation(url: string): boolean {
  return url === 'about:blank';
}

function routeExternalIfSafe(
  url: string,
  options: OverlayLayerHostOptions,
  openExternally = false,
): void {
  try {
    const parsed = new URL(url);
    if (
      !openExternally &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ) {
      void options.routeAppLink(url).catch(() => undefined);
    } else if (SAFE_EXTERNAL_SCHEMES.has(parsed.protocol)) {
      void openExternalGuarded(url).catch(() => undefined);
    }
  } catch {}
}

export function decideOverlayLayerWindowOpen(
  details: Pick<HandlerDetails, 'url' | 'frameName'>,
  sourceWebContentsId: number,
  openerWebContentsId: number,
): OverlayLayerSlot | null {
  if (
    details.url !== 'about:blank' ||
    sourceWebContentsId !== openerWebContentsId
  ) {
    return null;
  }
  return parseOverlayLayerFrameName(details.frameName);
}

export class OverlayLayerHost {
  private readonly layersByOpener = new WeakMap<
    WebContents,
    Map<OverlayLayerSlot, LayerRecord>
  >();
  private readonly records = new Set<LayerRecord>();
  private readonly followedWindows = new WeakMap<
    BrowserWindow,
    WindowFollowState
  >();
  private readonly observedWindows = new WeakSet<BrowserWindow>();
  private readonly observedOpeners = new WeakSet<WebContents>();

  constructor(private readonly options: OverlayLayerHostOptions) {}

  observeWindow(window: BrowserWindow): void {
    if (window.isDestroyed() || this.observedWindows.has(window)) return;
    const onClosed = (): void => {
      this.disposeWhere((record) => record.window === window);
      window.removeListener('closed', onClosed);
      this.observedWindows.delete(window);
    };
    this.observedWindows.add(window);
    window.on('closed', onClosed);
  }

  observeOpener(opener: WebContents): void {
    if (opener.isDestroyed() || this.observedOpeners.has(opener)) return;
    const disposeOpenerLayers = (): void => {
      this.disposeWhere((record) => record.opener === opener);
    };
    const onNavigation = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ): void => {
      if (details.isMainFrame && !details.isSameDocument) {
        disposeOpenerLayers();
      }
    };
    const onDestroyed = (): void => {
      disposeOpenerLayers();
      opener.off('did-start-navigation', onNavigation);
      opener.off('render-process-gone', disposeOpenerLayers);
      this.observedOpeners.delete(opener);
    };
    this.observedOpeners.add(opener);
    opener.on('did-start-navigation', onNavigation);
    opener.on('render-process-gone', disposeOpenerLayers);
    opener.once('destroyed', onDestroyed);
  }

  createWindowOpenResponse(
    window: BrowserWindow,
    slot: OverlayLayerSlot,
    opener: WebContents = window.webContents,
  ): Electron.WindowOpenHandlerResponse {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: {
          preload: undefined,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
        },
      },
      createWindow: (
        options: Electron.BrowserWindowConstructorOptions,
      ): WebContents => {
        const candidate: unknown = Reflect.get(options, 'webContents');
        if (!isElectronWebContents(candidate)) {
          throw new Error('Overlay layer popup did not provide a WebContents.');
        }
        this.adoptGuest(window, opener, slot, candidate);
        return candidate;
      },
    };
  }

  setBounds(opener: WebContents, request: OverlayLayerSetBoundsRequest): void {
    const record = this.layersByOpener.get(opener)?.get(request.slot);
    if (!record || record.disposed) return;

    record.bounds = request.bounds;
    record.follow = request.bounds === null ? null : (request.follow ?? null);
    if (request.bounds === null) {
      record.view.setVisible(false);
      return;
    }
    record.zoomFactor = opener.getZoomFactor();
    if (record.follow) this.followWindowResize(record);
    this.fitRecord(record);
    record.view.setVisible(true);
  }

  focus(opener: WebContents, request: OverlayLayerFocusRequest): void {
    const record = this.layersByOpener.get(opener)?.get(request.slot);
    if (!record || record.disposed) return;
    if (record.window.isDestroyed() || !record.window.isFocused()) return;

    if (request.target === 'layer') {
      if (!record.contents.isDestroyed()) record.contents.focus();
      return;
    }
    if (!opener.isDestroyed()) opener.focus();
  }

  raise(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    for (const record of Array.from(this.records)) {
      if (!record.disposed && record.window === window) {
        window.contentView.addChildView(record.view);
      }
    }
  }

  private adoptGuest(
    window: BrowserWindow,
    opener: WebContents,
    slot: OverlayLayerSlot,
    contents: WebContents,
  ): void {
    const view = new WebContentsView({ webContents: contents });
    view.setBackgroundColor(OVERLAY_LAYER_BACKGROUND);
    view.setVisible(false);

    contents.setWindowOpenHandler((details) => {
      routeExternalIfSafe(
        details.url,
        this.options,
        isOpenExternallyClick(details),
      );
      return { action: 'deny' };
    });
    const onWillNavigate = (
      details: Electron.Event<Electron.WebContentsWillNavigateEventParams>,
    ): void => {
      if (isAllowedOverlayNavigation(details.url)) return;
      details.preventDefault();
      routeExternalIfSafe(details.url, this.options);
    };
    const onWillFrameNavigate = (
      details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
    ): void => {
      if (!isAllowedOverlayNavigation(details.url)) details.preventDefault();
    };
    contents.on('will-navigate', onWillNavigate);
    contents.on('will-frame-navigate', onWillFrameNavigate);
    attachInputGuardsToContents(contents);
    registerIpcSurface(contents, 'aux');

    const oldRecord = this.layersByOpener.get(opener)?.get(slot);
    if (oldRecord) this.disposeRecord(oldRecord, true);
    const layers = this.layersForOpener(opener);

    const record: LayerRecord = {
      window,
      opener,
      slot,
      view,
      contents,
      onWillNavigate,
      onWillFrameNavigate,
      onDestroyed: (): void => this.disposeRecord(record, false),
      onBeforeMouseEvent: (_event, mouse): void => {
        if (mouse.type !== 'mouseUp') return;
        setImmediate((): void => {
          if (
            record.disposed ||
            this.layersByOpener.get(opener)?.get(slot) !== record ||
            window.isDestroyed() ||
            opener.isDestroyed() ||
            contents.isDestroyed()
          ) {
            return;
          }
          opener.focus();
        });
      },
      unregisterZoom: (): void => undefined,
      bounds: null,
      follow: null,
      zoomFactor: opener.getZoomFactor(),
      disposed: false,
    };

    contents.setZoomFactor(record.zoomFactor);
    window.contentView.addChildView(view);
    layers.set(slot, record);
    this.records.add(record);
    contents.on('destroyed', record.onDestroyed);
    contents.on('before-mouse-event', record.onBeforeMouseEvent);
    record.unregisterZoom = registerUiZoomContents(contents, (zoomFactor) => {
      record.zoomFactor = zoomFactor;
      this.fitRecord(record);
    });
    this.options.onLayerAttached(window);
  }

  private fitRecord(record: LayerRecord): void {
    if (record.disposed || record.bounds === null) return;
    if (record.contents.isDestroyed() || record.window.isDestroyed()) return;
    record.view.setBounds(
      cssRectToWindowDips(
        this.placedBounds(record, record.bounds),
        record.zoomFactor,
      ),
    );
  }

  private placedBounds(
    record: LayerRecord,
    bounds: OverlayLayerRect,
  ): OverlayLayerRect {
    const follow = record.follow;
    if (!follow) return bounds;
    const state = this.followedWindows.get(record.window);
    const content = record.window.getContentBounds();
    const zoom = record.zoomFactor > 0 ? record.zoomFactor : 1;
    const viewport = {
      width: Math.round(content.width / zoom),
      height: Math.round(content.height / zoom),
    };
    const same =
      Math.abs(viewport.width - follow.viewport.width) <= 1 &&
      Math.abs(viewport.height - follow.viewport.height) <= 1;
    const resizing =
      state !== undefined &&
      Date.now() - state.resizedAt <= WINDOW_RESIZE_ACTIVE_MS;
    if (!resizing) {
      if (state) state.viewportTracksWindow = same;
      return bounds;
    }
    if (same || state?.viewportTracksWindow !== true) return bounds;
    return followedOverlayBounds(bounds, follow, viewport);
  }

  private followWindowResize(record: LayerRecord): void {
    const window = record.window;
    if (window.isDestroyed() || this.followedWindows.has(window)) return;
    const content = window.getContentBounds();
    const zoom = record.zoomFactor > 0 ? record.zoomFactor : 1;
    const follow = record.follow;
    this.followedWindows.set(window, {
      resizedAt: 0,
      viewportTracksWindow:
        follow !== null &&
        Math.abs(Math.round(content.width / zoom) - follow.viewport.width) <=
          1 &&
        Math.abs(Math.round(content.height / zoom) - follow.viewport.height) <=
          1,
    });
    window.on('resize', () => {
      const state = this.followedWindows.get(window);
      if (!state || window.isDestroyed()) return;
      state.resizedAt = Date.now();
      for (const candidate of Array.from(this.records)) {
        if (
          candidate.window === window &&
          candidate.follow !== null &&
          candidate.bounds !== null
        ) {
          this.fitRecord(candidate);
        }
      }
    });
  }

  private layersForOpener(
    opener: WebContents,
  ): Map<OverlayLayerSlot, LayerRecord> {
    let layers = this.layersByOpener.get(opener);
    if (!layers) {
      layers = new Map<OverlayLayerSlot, LayerRecord>();
      this.layersByOpener.set(opener, layers);
    }
    return layers;
  }

  private disposeWhere(matches: (record: LayerRecord) => boolean): void {
    for (const record of Array.from(this.records)) {
      if (matches(record)) this.disposeRecord(record, true);
    }
  }

  private disposeRecord(record: LayerRecord, closeContents: boolean): void {
    if (record.disposed) return;
    record.disposed = true;
    this.records.delete(record);

    const layers = this.layersByOpener.get(record.opener);
    if (layers?.get(record.slot) === record) {
      layers.delete(record.slot);
      if (layers.size === 0) this.layersByOpener.delete(record.opener);
    }

    record.contents.off('destroyed', record.onDestroyed);
    record.contents.off('before-mouse-event', record.onBeforeMouseEvent);
    record.contents.off('will-navigate', record.onWillNavigate);
    record.contents.off('will-frame-navigate', record.onWillFrameNavigate);
    record.unregisterZoom();
    if (!record.window.isDestroyed()) {
      record.window.contentView.removeChildView(record.view);
    }
    if (closeContents && !record.contents.isDestroyed()) {
      record.contents.close({ waitForBeforeUnload: false });
    }
  }
}
