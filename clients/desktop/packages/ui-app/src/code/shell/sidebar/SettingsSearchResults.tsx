'use client';

import type { JSX, ReactNode } from 'react';
import { HighlightedText, SidebarNavRow } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SidebarPageNavGroup } from './SidebarPageNav';

export interface SettingsSearchTab {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly keywords?: string;
}

export interface SettingsSearchEntry {
  readonly id: string;
  readonly label: string;
  readonly tabId: string;
  readonly keywords?: string;
  readonly labelIsPrivate?: boolean;
}

export interface SettingsSearchMatches {
  readonly tabs: readonly SettingsSearchTab[];
  readonly settings: readonly SettingsSearchEntry[];
}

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
  readonly tabs: readonly SettingsSearchTab[];
  readonly matches: SettingsSearchMatches;
  readonly query: string;
  readonly onOpenTab: (tab: SettingsSearchTab) => void;
  readonly onOpenSetting: (entry: SettingsSearchEntry) => void;
  readonly testIdPrefix: string;
}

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
                icon={null}
                className="text-left"
                data-testid={`${testIdPrefix}search-setting-${entry.id}`}
                onClick={() => onOpenSetting(entry)}
              >
                <span
                  className={`min-w-0 truncate-fade ${entry.labelIsPrivate === true ? REPLAY_MASK_CLASS : ''}`}
                >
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
