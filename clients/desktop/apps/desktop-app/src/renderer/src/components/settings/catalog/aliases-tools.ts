import type { SettingsSectionAliases } from './types';

/**
 * Sections whose rows now live on the connections, git, terminal, files,
 * browser tabs: a request for one opens that tab, scrolled to the row that
 * replaced it.
 */
export const TOOLS_SECTION_ALIASES: SettingsSectionAliases = {
  // Environments: the list under Presets on the Terminal tab.
  environment: { tab: 'terminal', scrollTo: 'environments-new-environment' },
  // Applications: the "Open in" list on the Files tab.
  applications: { tab: 'files', scrollTo: 'settings-tab-applications' },
  // Plan detection: the Plan files built-in rules on the Files tab.
  'plan-detection': {
    tab: 'files',
    scrollTo: 'settings-plan-detection-builtins',
  },
  // Code Graph: its availability row on the Files tab. The generation
  // timeout row is gone and the generation queue moves to Advanced.
  'code-graph': { tab: 'files', scrollTo: 'settings-files-code-graph' },
};
