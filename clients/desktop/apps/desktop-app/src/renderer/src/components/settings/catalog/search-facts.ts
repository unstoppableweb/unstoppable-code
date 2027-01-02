import type { DesktopSettingsSearchEntry, SettingsSearchFacts } from './types';

export function offeredSearchEntries(
  entries: readonly DesktopSettingsSearchEntry[],
  facts: SettingsSearchFacts,
): readonly DesktopSettingsSearchEntry[] {
  return entries
    .filter((entry) => entry.shown?.(facts) ?? true)
    .map((entry) =>
      entry.labelFor === undefined
        ? entry
        : { ...entry, ...entry.labelFor(facts) },
    );
}

export function labsListed(
  id: string,
): (facts: SettingsSearchFacts) => boolean {
  return (facts) => facts.labs.has(id);
}

export function openInAppFound(
  id: string,
): (facts: SettingsSearchFacts) => boolean {
  return (facts) => facts.openInApps.has(id);
}
