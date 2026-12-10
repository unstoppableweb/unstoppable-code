import { isReadingSettingsPath } from '@canopy/protocol/settings/route-paths';

/**
 * How the app frame treats the left rail on a route.
 *
 * - `main`: the existing main navigation (AppSidebar, App Advisor, plugins).
 * - `settings`: the settings navigation with Back, replacing the main rail and
 *   filling the mobile drawer.
 * - `hidden`: no rail, divider, drawer, or default mobile top bar.
 */
export type RailTreatment = 'main' | 'settings' | 'hidden';

/**
 * Top-level sections that render the settings navigation, with descendants,
 * except their pages to read (`isReadingSettingsPath`: Timeline, Statistics
 * and Digests), which keep the main navigation.
 */
export const SETTINGS_RAIL_SECTIONS: ReadonlySet<string> = new Set([
  'account',
  'organization',
  'admin',
]);

/**
 * Top-level sections that render no navigation chrome: desktop sign-in
 * confirmation (including recovery) stays centered, and shared plans and runs
 * read as standalone documents.
 */
export const HIDDEN_RAIL_SECTIONS: ReadonlySet<string> = new Set([
  'desktop-auth',
  'plans',
  'runs',
]);

/**
 * Classify a route by its first complete path segment, ignoring any query or
 * hash suffix and trailing slashes. `/accounting` and `/plans-archive` stay
 * `main`; so do null, empty, and unmapped routes.
 */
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
