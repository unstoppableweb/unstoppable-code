import { BRAND_COLOR_MODES } from '@canopy/protocol/brand';

export const LEGACY_THEME_STORAGE_KEY = 'theme';

export function brandThemeStorageKey(brandId: string): string {
  return `${brandId}-theme`;
}

function encodeForInlineScript(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function buildThemeStorageMigrationScript(brandId: string): string {
  const nextKey = encodeForInlineScript(brandThemeStorageKey(brandId));
  const legacyKey = encodeForInlineScript(LEGACY_THEME_STORAGE_KEY);
  const allowedModes = BRAND_COLOR_MODES.map(encodeForInlineScript).join(',');
  return `(function(){try{var n=${nextKey};if(localStorage.getItem(n)!==null)return;var v=localStorage.getItem(${legacyKey});if([${allowedModes}].indexOf(v)===-1)return;localStorage.setItem(n,v);}catch(e){}})();`;
}
