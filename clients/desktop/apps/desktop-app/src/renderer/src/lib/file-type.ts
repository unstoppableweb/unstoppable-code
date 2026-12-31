export function getFilenameFromPath(filePath: string): string {
  const slashIndex = Math.max(
    filePath.lastIndexOf('/'),
    filePath.lastIndexOf('\\'),
  );
  return slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1);
}

export const IMAGE_FILENAME =
  /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/i;

export const PREVIEWABLE_IMAGE_FILENAME = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

export { VIDEO_FILENAME } from '@canopy/ui-shared/lib';
