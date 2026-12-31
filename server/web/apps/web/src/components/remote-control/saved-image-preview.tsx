'use client';

import { useEffect, useRef, type JSX } from 'react';
import type { FileDocumentRenderFailure } from '@canopy/ui-app';

const SAVED_RASTER_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-ms-bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
const SVG_MEDIA_TYPE = 'image/svg+xml';

function essenceOf(mediaType: string): string {
  return mediaType.split(';')[0].trim().toLowerCase();
}

export function isSavedPreviewImageType(mediaType: string): boolean {
  const essence = essenceOf(mediaType);
  return SAVED_RASTER_IMAGE_TYPES.has(essence) || essence === SVG_MEDIA_TYPE;
}

export interface SavedImageSource {
  readonly src: string;
  readonly dispose?: () => void;
}

export async function createSavedImageSource(
  bytes: ArrayBuffer,
  mediaType: string,
): Promise<SavedImageSource | null> {
  const essence = essenceOf(mediaType);
  if (essence === SVG_MEDIA_TYPE) {
    const { svgImageDataUrl } = await import('@canopy/ui-shared/lib/svg-image');
    const src = svgImageDataUrl(bytes);
    return src === null ? null : { src };
  }
  if (!SAVED_RASTER_IMAGE_TYPES.has(essence)) return null;
  const src = URL.createObjectURL(new Blob([bytes], { type: essence }));
  return { src, dispose: () => URL.revokeObjectURL(src) };
}

export function SavedImagePreview({
  bytes,
  mediaType,
  fileName,
  onRenderFailure,
}: {
  readonly bytes: ArrayBuffer;
  readonly mediaType: string;
  readonly fileName: string;
  readonly onRenderFailure: (failure: FileDocumentRenderFailure) => void;
}): JSX.Element {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const element = image.current;
    let cancelled = false;
    let source: SavedImageSource | null = null;
    createSavedImageSource(bytes, mediaType).then(
      (result) => {
        if (cancelled || element === null) {
          result?.dispose?.();
          return;
        }
        if (result === null) {
          onRenderFailure('corrupt');
          return;
        }
        source = result;
        element.src = result.src;
      },
      () => {
        if (!cancelled) onRenderFailure('corrupt');
      },
    );
    return () => {
      cancelled = true;
      element?.removeAttribute('src');
      source?.dispose?.();
    };
  }, [bytes, mediaType, onRenderFailure]);
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={image}
        alt={fileName}
        className="max-h-full max-w-full object-contain"
        onError={() => onRenderFailure('corrupt')}
        data-testid="saved-image-preview"
      />
    </div>
  );
}
