/* eslint-disable react-refresh/only-export-components */
import { useSyncExternalStore, type JSX, type ReactNode } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { BrowserTabPreviewCard } from '@canopy/ui-shared/components/panels';
import { useBrowserStore } from '@/stores/browserStore';
import {
  BrowserPanelTabIcon,
  boundBrowserId,
  selectBrowserSnapshotById,
  useBrowserLabel,
} from './tab-display';

export const BROWSER_TAB_PREVIEW_WIDTH = 544;
export const BROWSER_TAB_PREVIEW_HEIGHT = 306;
const BROWSER_TAB_PREVIEW_JPEG_QUALITY = 0.8;
const BROWSER_TAB_PREVIEW_MIN_INTERVAL_MS = 1000;
const BROWSER_TAB_PREVIEW_LIMIT = 24;

export interface BrowserTabPreview {
  readonly url: string;
  readonly src: string;
  readonly capturedAt: number;
}

export type BrowserTabPreviewScaler = (
  image: HTMLImageElement,
) => string | null;

export function browserTabPreviewSourceRect(
  width: number,
  height: number,
): { width: number; height: number } {
  const ratio = BROWSER_TAB_PREVIEW_WIDTH / BROWSER_TAB_PREVIEW_HEIGHT;
  return {
    width: Math.min(width, Math.round(height * ratio)),
    height: Math.min(height, Math.round(width / ratio)),
  };
}

function scaleToPreview(image: HTMLImageElement): string | null {
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (width <= 0 || height <= 0) return null;
  const canvas = document.createElement('canvas');
  canvas.width = BROWSER_TAB_PREVIEW_WIDTH;
  canvas.height = BROWSER_TAB_PREVIEW_HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const source = browserTabPreviewSourceRect(width, height);
  context.drawImage(
    image,
    0,
    0,
    source.width,
    source.height,
    0,
    0,
    BROWSER_TAB_PREVIEW_WIDTH,
    BROWSER_TAB_PREVIEW_HEIGHT,
  );
  return canvas.toDataURL('image/jpeg', BROWSER_TAB_PREVIEW_JPEG_QUALITY);
}

const previews = new Map<string, BrowserTabPreview>();
const listeners = new Set<() => void>();
const scaler: BrowserTabPreviewScaler = scaleToPreview;

function notify(): void {
  listeners.forEach((listener) => listener());
}

export function recordBrowserTabPreview(
  browserId: string,
  url: string,
  image: HTMLImageElement,
  now: number = performance.now(),
): void {
  if (url.length === 0) return;
  const current = previews.get(browserId);
  if (
    current !== undefined &&
    current.url === url &&
    now - current.capturedAt < BROWSER_TAB_PREVIEW_MIN_INTERVAL_MS
  ) {
    return;
  }
  const src = scaler(image);
  if (src === null) return;
  previews.delete(browserId);
  previews.set(browserId, { url, src, capturedAt: now });
  if (previews.size > BROWSER_TAB_PREVIEW_LIMIT) {
    const oldest = previews.keys().next().value;
    if (oldest !== undefined) previews.delete(oldest);
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useBrowserTabPreview(
  browserId: string,
): BrowserTabPreview | undefined {
  return useSyncExternalStore(subscribe, () => previews.get(browserId));
}

function DesktopBrowserTabPreview({
  browserId,
}: {
  browserId: string;
}): JSX.Element {
  const title = useBrowserLabel(browserId);
  const url = useBrowserStore(
    (s) => selectBrowserSnapshotById(s.worktrees, browserId)?.url ?? '',
  );
  const preview = useBrowserTabPreview(browserId);
  return (
    <BrowserTabPreviewCard
      title={title}
      url={url === 'about:blank' ? '' : url}
      previewSrc={
        preview !== undefined && preview.url === url ? preview.src : null
      }
      fallbackIcon={<BrowserPanelTabIcon browserId={browserId} />}
    />
  );
}

export function renderBrowserTabHoverCard(
  tab: PanelTabModel,
): ReactNode | null {
  const browserId = boundBrowserId(tab);
  if (browserId === null) return null;
  return <DesktopBrowserTabPreview browserId={browserId} />;
}
