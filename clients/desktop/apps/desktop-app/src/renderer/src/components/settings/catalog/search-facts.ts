import type { DesktopSettingsSearchEntry, SettingsSearchFacts } from './types';

/** The entries whose rows this window renders. */
export function offeredSearchEntries(
  entries: readonly DesktopSettingsSearchEntry[],
  facts: SettingsSearchFacts,
): readonly DesktopSettingsSearchEntry[] {
  return entries.filter((entry) => entry.shown?.(facts) ?? true);
}

/** A Labs experiment's row, once main has confirmed it is listed. */
export function labsListed(
  id: string,
): (facts: SettingsSearchFacts) => boolean {
  return (facts) => facts.labs.has(id);
}

/** An "Open in" app's switch, once the app is found on this computer. */
export function openInAppFound(
  id: string,
): (facts: SettingsSearchFacts) => boolean {
  return (facts) => facts.openInApps.has(id);
}
