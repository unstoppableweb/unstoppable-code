import type { ServerResponse } from 'node:http';
import { BRAND } from '@canopy/brand/current';
import {
  writeBrandedCallbackPage as writeCallbackPage,
  type BrandedCallbackPageOptions,
  type CallbackPageBrand,
} from '@canopy/core-runtime/node/branded-callback-page';

export const CALLBACK_PAGE_BRAND: CallbackPageBrand = {
  displayName: BRAND.displayName,
  style: {
    logoSvg: BRAND.assets.logoSvg,
    light: BRAND.theme.default.light,
    dark: BRAND.theme.default.dark,
  },
};

export function writeBrandedCallbackPage(
  response: ServerResponse,
  statusCode: number,
  options: BrandedCallbackPageOptions,
): void {
  writeCallbackPage(response, statusCode, CALLBACK_PAGE_BRAND, options);
}
