export const HOME_BELOW_COMPOSER_GALLERY_STORAGE_KEY =
  'canopy.dev.homeBelowComposerGallery';

export function isHomeBelowComposerGalleryEnabled(): boolean {
  if (__CANOPY_E2E__) return false;
  if (window.devInfo?.isDev !== true) return false;
  try {
    return (
      window.localStorage.getItem(HOME_BELOW_COMPOSER_GALLERY_STORAGE_KEY) ===
      '1'
    );
  } catch {
    return false;
  }
}
