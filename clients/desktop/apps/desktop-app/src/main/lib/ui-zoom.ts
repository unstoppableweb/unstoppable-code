import { BrowserWindow, screen, type Rectangle } from 'electron';
import {
  UI_SCALE_DEFAULT,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
} from '@canopy/desktop-shared/lib/ui-scale';
import { isVisualPreviewWindow } from '../browser/visual-preview-service';

export { UI_SCALE_DEFAULT, UI_SCALE_MAX, UI_SCALE_MIN };

export interface WindowMinimumSize {
  width: number;
  height: number;
}

export interface ZoomableBrowserWindow {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getBounds(): Rectangle;
  setBounds(bounds: Partial<Rectangle>): void;
  setMinimumSize(width: number, height: number): void;
  setWindowButtonPosition?(position: Electron.Point | null): void;
  webContents: {
    isDestroyed(): boolean;
    setZoomFactor(factor: number): void;
  };
}

const baseMinimumSizes = new WeakMap<object, WindowMinimumSize>();

type WindowButtonPositionForZoom = (zoomFactor: number) => Electron.Point;

const windowButtonPositions = new WeakMap<
  object,
  WindowButtonPositionForZoom
>();

export function uiScaleToZoomFactor(uiScale: number | undefined): number {
  if (typeof uiScale !== 'number' || !Number.isFinite(uiScale)) {
    return UI_SCALE_DEFAULT / 100;
  }
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, uiScale)) / 100;
}

export function uiZoomWebPreferences(
  uiScale: number | undefined,
): Pick<Electron.WebPreferences, 'zoomFactor'> {
  return { zoomFactor: uiScaleToZoomFactor(uiScale) };
}

export function scaledMinimumSize(
  base: WindowMinimumSize,
  zoomFactor: number,
  workArea?: Pick<Rectangle, 'width' | 'height'>,
): WindowMinimumSize {
  const width = Math.ceil(base.width * zoomFactor);
  const height = Math.ceil(base.height * zoomFactor);
  if (!workArea) return { width, height };
  return {
    width: Math.min(width, workArea.width),
    height: Math.min(height, workArea.height),
  };
}

export function boundsSatisfyingMinimum(
  bounds: Rectangle,
  minimum: WindowMinimumSize,
  workArea: Rectangle,
): Rectangle | null {
  if (bounds.width >= minimum.width && bounds.height >= minimum.height) {
    return null;
  }
  const width = Math.max(bounds.width, minimum.width);
  const height = Math.max(bounds.height, minimum.height);
  return {
    x: Math.max(
      workArea.x,
      Math.min(bounds.x, workArea.x + workArea.width - width),
    ),
    y: Math.max(
      workArea.y,
      Math.min(bounds.y, workArea.y + workArea.height - height),
    ),
    width,
    height,
  };
}

export function cssRectToWindowDips(
  rect: Rectangle,
  zoomFactor: number,
): Rectangle {
  const left = Math.round(rect.x * zoomFactor);
  const top = Math.round(rect.y * zoomFactor);
  return {
    x: left,
    y: top,
    width: Math.round((rect.x + rect.width) * zoomFactor) - left,
    height: Math.round((rect.y + rect.height) * zoomFactor) - top,
  };
}

function workAreaFor(window: ZoomableBrowserWindow): Rectangle {
  return screen.getDisplayMatching(window.getBounds()).workArea;
}

export function registerUiZoomMinimumSize(
  window: ZoomableBrowserWindow,
  base: WindowMinimumSize,
): void {
  baseMinimumSizes.set(window, base);
}

export function registerUiZoomWindowButtons(
  window: ZoomableBrowserWindow,
  positionForZoom: WindowButtonPositionForZoom,
): void {
  windowButtonPositions.set(window, positionForZoom);
}

export function applyUiZoomToWindow(
  window: ZoomableBrowserWindow,
  zoomFactor: number,
): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  window.webContents.setZoomFactor(zoomFactor);
  const buttonPosition = windowButtonPositions.get(window);
  if (buttonPosition) {
    window.setWindowButtonPosition?.(buttonPosition(zoomFactor));
  }
  const base = baseMinimumSizes.get(window);
  if (!base) return;
  const workArea = workAreaFor(window);
  const minimum = scaledMinimumSize(base, zoomFactor, workArea);
  window.setMinimumSize(minimum.width, minimum.height);
  if (window.isMaximized() || window.isFullScreen()) return;
  const grown = boundsSatisfyingMinimum(window.getBounds(), minimum, workArea);
  if (grown) window.setBounds(grown);
}

export async function applySavedUiZoom(
  window: ZoomableBrowserWindow,
  readUiScale: () => Promise<number | undefined>,
): Promise<void> {
  const uiScale = await readUiScale().catch(() => undefined);
  applyUiZoomToWindow(window, uiScaleToZoomFactor(uiScale));
}

interface ZoomableContents {
  isDestroyed(): boolean;
  setZoomFactor(factor: number): void;
}

const zoomedContents = new Map<
  ZoomableContents,
  (zoomFactor: number) => void
>();

export function registerUiZoomContents(
  contents: ZoomableContents,
  onZoom: (zoomFactor: number) => void,
): () => void {
  zoomedContents.set(contents, onZoom);
  return (): void => {
    zoomedContents.delete(contents);
  };
}

export function applyUiZoomToAllWindows(zoomFactor: number): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (isVisualPreviewWindow(window)) continue;
    applyUiZoomToWindow(window, zoomFactor);
  }
  for (const [contents, onZoom] of Array.from(zoomedContents)) {
    if (contents.isDestroyed()) {
      zoomedContents.delete(contents);
      continue;
    }
    contents.setZoomFactor(zoomFactor);
    onZoom(zoomFactor);
  }
}
