'use client';

import type { JSX, ReactNode } from 'react';
import { SidebarNavRow } from '@canopy/ui-shared/components';
import { SidebarPageNavGroup } from './SidebarPageNav';

/** A tab of the settings rail, as search lists it. */
export interface SettingsSearchTab {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  /** Other words a person might search for the tab by. */
  readonly keywords?: string;
}

/** One setting search can find, on the tab that holds it. */
export interface SettingsSearchEntry {
  /** Unique across the catalog. */
  readonly id: string;
  readonly label: string;
  /** The tab that holds it (`SettingsSearchTab.id`). */
  readonly tabId: string;
  /** Other words a person might search for it by, such as a description. */
  readonly keywords?: string;
}

export interface SettingsSearchMatches {
  readonly tabs: readonly SettingsSearchTab[];
  readonly settings: readonly SettingsSearchEntry[];
}

/**
 * The tabs and settings whose names or keywords contain the query, ignoring
 * case and surrounding space, in catalog order. An empty query matches
 * nothing.
 */
export function searchSettings(
  tabs: readonly SettingsSearchTab[],
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchMatches {
  const needle = query.trim().toLowerCase();
  if (needle === '') return { tabs: [], settings: [] };
  const known = new Set(tabs.map((tab) => tab.id));
  const matches = (text: string): boolean =>
    text.toLowerCase().includes(needle);
  return {
    tabs: tabs.filter((tab) => matches(`${tab.label} ${tab.keywords ?? ''}`)),
    settings: entries.filter(
      (entry) =>
        known.has(entry.tabId) &&
        matches(`${entry.label} ${entry.keywords ?? ''}`),
    ),
  };
}

export interface SettingsSearchResultsProps {
  /** The tabs this host offers, in rail order. */
  readonly tabs: readonly SettingsSearchTab[];
  readonly matches: SettingsSearchMatches;
  readonly onOpenTab: (tab: SettingsSearchTab) => void;
  readonly onOpenSetting: (entry: SettingsSearchEntry) => void;
  /** Test-id prefix for the result groups and rows. */
  readonly testIdPrefix: string;
}

/**
 * Search results in the settings rail, in place of its groups: matching
 * tabs first, then matching settings grouped under the tab that holds
 * them. Choosing a setting opens its tab and brings the setting into view.
 */
export function SettingsSearchResults({
  tabs,
  matches,
  onOpenTab,
  onOpenSetting,
  testIdPrefix,
}: SettingsSearchResultsProps): JSX.Element {
  if (matches.tabs.length === 0 && matches.settings.length === 0) {
    return (
      <p
        className="px-2 pt-3 text-xs fg-tertiary"
        data-testid={`${testIdPrefix}search-empty`}
      >
        No settings found
      </p>
    );
  }
  const tabsById = new Map(tabs.map((tab) => [tab.id, tab] as const));
  const holdingTabs = [
    ...new Set(matches.settings.map((entry) => entry.tabId)),
  ].flatMap((id) => {
    const tab = tabsById.get(id);
    return tab === undefined ? [] : [tab];
  });
  return (
    <>
      {matches.tabs.length > 0 ? (
        <SidebarPageNavGroup
          label="Pages"
          ariaLabel="Pages"
          testId={`${testIdPrefix}search-pages`}
        >
          {matches.tabs.map((tab) => (
            <SidebarNavRow
              key={tab.id}
              icon={tab.icon}
              className="text-left"
              data-testid={`${testIdPrefix}search-page-${tab.id}`}
              onClick={() => onOpenTab(tab)}
            >
              {tab.label}
            </SidebarNavRow>
          ))}
        </SidebarPageNavGroup>
      ) : null}
      {holdingTabs.map((tab) => (
        <SidebarPageNavGroup
          key={tab.id}
          label={tab.label}
          ariaLabel={tab.label}
          testId={`${testIdPrefix}search-tab-${tab.id}`}
        >
          {matches.settings
            .filter((entry) => entry.tabId === tab.id)
            .map((entry) => (
              <SidebarNavRow
                key={entry.id}
                icon={tab.icon}
                className="text-left"
                data-testid={`${testIdPrefix}search-setting-${entry.id}`}
                onClick={() => onOpenSetting(entry)}
              >
                <span className="min-w-0 truncate">{entry.label}</span>
              </SidebarNavRow>
            ))}
        </SidebarPageNavGroup>
      ))}
    </>
  );
}
