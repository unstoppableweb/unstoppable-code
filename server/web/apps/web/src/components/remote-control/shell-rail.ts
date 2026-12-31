import { isReadingSettingsPath } from '@canopy/protocol/settings/route-paths';

export type RailTreatment = 'main' | 'settings' | 'hidden';

export const SETTINGS_RAIL_SECTIONS: ReadonlySet<string> = new Set([
  'account',
  'organization',
  'admin',
]);

export const HIDDEN_RAIL_SECTIONS: ReadonlySet<string> = new Set([
  'desktop-auth',
  'plans',
  'runs',
]);

export function resolveRailTreatment(pathname: string | null): RailTreatment {
  if (!pathname) return 'main';
  const path = pathname.split(/[?#]/, 1)[0] ?? '';
  const section = path.split('/').find((segment) => segment !== '');
  if (section === undefined) return 'main';
  if (SETTINGS_RAIL_SECTIONS.has(section))
    return isReadingSettingsPath(path) ? 'main' : 'settings';
  if (HIDDEN_RAIL_SECTIONS.has(section)) return 'hidden';
  return 'main';
}
