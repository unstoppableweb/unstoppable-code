import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import {
  DEFAULT_PLUGIN_RECOMMENDATION_ROLE,
  ROLE_PLUGIN_RECOMMENDATIONS,
} from '@canopy/protocol/plugin-catalog';

export function orderedRolePluginNames(
  selectedRoles: readonly ProfileRoleId[] | null,
  excludedNames: ReadonlySet<string>,
): string[] {
  const effectiveRoles = selectedRoles?.length
    ? selectedRoles
    : [DEFAULT_PLUGIN_RECOMMENDATION_ROLE];
  const seen = new Set(excludedNames);
  const names: string[] = [];
  for (const role of effectiveRoles) {
    for (const name of ROLE_PLUGIN_RECOMMENDATIONS[role]) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

export const ROLE_PLUGIN_PROMPT_OVERRIDES: Readonly<Record<string, string>> = {
  figma:
    'Summarize the latest changes in my Figma designs and flag what needs review',
};

export interface UniversalPluginSuggestionDef {
  id: string;
  displayName: string;
  description: string;
  promptText: string;
  pluginNames: readonly string[];
  promptPluginNames?: readonly string[];
  logoName: string;
  searchQuery: string;
}

export const UNIVERSAL_PLUGIN_SUGGESTIONS: readonly UniversalPluginSuggestionDef[] =
  [
    {
      id: 'gmail',
      displayName: 'Gmail',
      description: 'Work with email and replies',
      promptText: 'Summarize the emails waiting on my reply',
      pluginNames: ['gmail', 'gmail-gmailmcp'],
      logoName: 'gmail-gmailmcp',
      searchQuery: 'gmail',
    },
    {
      id: 'google-calendar',
      displayName: 'Google Calendar',
      description: 'Prepare for meetings and find time',
      promptText: 'Prep me for my next meeting',
      pluginNames: ['google-calendar', 'google-calendar-calendarmcp', 'gcal'],
      logoName: 'google-calendar-calendarmcp',
      searchQuery: 'google calendar',
    },
    {
      id: 'slack',
      displayName: 'Slack',
      description: 'Catch up on channels and threads',
      promptText: 'Are there any threads I need to follow up with in Slack?',
      pluginNames: ['slack'],
      logoName: 'slack',
      searchQuery: 'slack',
    },
    {
      id: 'notion',
      displayName: 'Notion',
      description: 'Work with your notes and docs',
      promptText: 'Summarize recent updates in Notion',
      pluginNames: ['notion'],
      logoName: 'notion',
      searchQuery: 'notion',
    },
    {
      id: 'google-drive',
      displayName: 'Google Drive',
      description: 'Work with documents and spreadsheets',
      promptText:
        'Analyze a spreadsheet from my Google Drive and chart the key trends',
      pluginNames: ['google-drive', 'google-drive-drivemcp'],
      logoName: 'google-drive-drivemcp',
      searchQuery: 'google drive',
    },
    {
      id: 'datadog',
      displayName: 'Datadog',
      description: 'Understand your services and alerts',
      promptText:
        'Review recent Datadog alerts and summarize which services need attention',
      pluginNames: ['datadog'],
      logoName: 'datadog',
      searchQuery: 'datadog',
    },
  ];

const CONNECTED_WHEN_NEEDED_TOOL_KEYS: ReadonlySet<string> = new Set([
  'github',
]);

export function checklistConnectionTiles<T extends { key: string }>(
  tools: readonly T[],
): T[] {
  return tools.filter((tool) => !CONNECTED_WHEN_NEEDED_TOOL_KEYS.has(tool.key));
}
