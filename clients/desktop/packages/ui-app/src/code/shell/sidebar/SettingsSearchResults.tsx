'use client';

import type { JSX, ReactNode } from 'react';
import { HighlightedText, SidebarNavRow } from '@canopy/ui-shared/components';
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

/**
 * Where the query appears in `text`, ignoring case: every occurrence, as the
 * character indices `HighlightedText` marks.
 */
export function settingsSearchMatchIndices(
  text: string,
  query: string,
): number[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];
  const haystack = text.toLowerCase();
  const indices: number[] = [];
  let from = haystack.indexOf(needle);
  while (from !== -1) {
    for (let index = from; index < from + needle.length; index += 1) {
      indices.push(index);
    }
    from = haystack.indexOf(needle, from + needle.length);
  }
  return indices;
}

export interface SettingsSearchResultsProps {
  /** The tabs this host offers, in rail order. */
  readonly tabs: readonly SettingsSearchTab[];
  readonly matches: SettingsSearchMatches;
  /** The search text, so each result marks the letters it matched. */
  readonly query: string;
  readonly onOpenTab: (tab: SettingsSearchTab) => void;
  readonly onOpenSetting: (entry: SettingsSearchEntry) => void;
  /** Test-id prefix for the result groups and rows. */
  readonly testIdPrefix: string;
}

/**
 * Search results in the settings rail, in place of its groups, one group per
 * page in rail order: the page itself as a row with its icon, then the
 * settings on it that match, as rows without an icon whose names line up
 * with the page's. A page shows when its own name matches or when it holds a
 * matching setting, so the page row works as the group's heading and its
 * way in. The letters that match the query are marked in every row.
 * Choosing a setting opens its page and brings the setting into view.
 */
export function SettingsSearchResults({
  tabs,
  matches,
  query,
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
  const matchedTabIds = new Set(matches.tabs.map((tab) => tab.id));
  const holdingTabIds = new Set(matches.settings.map((entry) => entry.tabId));
  const shownTabs = tabs.filter(
    (tab) => matchedTabIds.has(tab.id) || holdingTabIds.has(tab.id),
  );
  return (
    // With the first group's own `pt-1`, the list starts `pt-2` below the
    // field: the gap the scope picker keeps when no search is under way.
    <div className="flex flex-col pt-1">
      {shownTabs.map((tab) => (
        <SidebarPageNavGroup
          key={tab.id}
          label={null}
          ariaLabel={tab.label}
          testId={`${testIdPrefix}search-tab-${tab.id}`}
        >
          <SidebarNavRow
            icon={tab.icon}
            className="text-left"
            data-testid={`${testIdPrefix}search-page-${tab.id}`}
            onClick={() => onOpenTab(tab)}
          >
            <span className="min-w-0 truncate-fade">
              <HighlightedText
                text={tab.label}
                indices={settingsSearchMatchIndices(tab.label, query)}
              />
            </span>
          </SidebarNavRow>
          {matches.settings
            .filter((entry) => entry.tabId === tab.id)
            .map((entry) => (
              <SidebarNavRow
                key={entry.id}
                // The empty slot keeps the name on the page name's column.
                icon={null}
                className="text-left"
                data-testid={`${testIdPrefix}search-setting-${entry.id}`}
                onClick={() => onOpenSetting(entry)}
              >
                <span className="min-w-0 truncate-fade">
                  <HighlightedText
                    text={entry.label}
                    indices={settingsSearchMatchIndices(entry.label, query)}
                  />
                </span>
              </SidebarNavRow>
            ))}
        </SidebarPageNavGroup>
      ))}
    </div>
  );
}
