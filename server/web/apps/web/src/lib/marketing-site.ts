// ---------------------------------------------------------------------------
// `CANOPY_WEB_MARKETING_SITE=on|off` (CAN-7958).
//
// One gate, applied where the brand is resolved: under `off`, the brand
// `src/lib/brand.ts` serves has no `web.marketing`, so every
// `hasMarketingSurface(brand)` caller renders its existing neutral shell or
// 404s. Read at request time, never at build time. Both profiles default to
// `on`; an invalid value stops the boot check and reads as `on` here.
// ---------------------------------------------------------------------------

import { readSetting, type EnvSource } from './config/env';

export function isMarketingSiteEnabled(env: EnvSource = process.env): boolean {
  return readSetting('CANOPY_WEB_MARKETING_SITE', env) !== 'off';
}
