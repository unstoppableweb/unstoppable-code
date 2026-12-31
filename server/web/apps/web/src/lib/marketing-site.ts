import { readSetting, type EnvSource } from './config/env';

export function isMarketingSiteEnabled(env: EnvSource = process.env): boolean {
  return readSetting('CANOPY_WEB_MARKETING_SITE', env) !== 'off';
}
