import { brandText } from '@/lib/brand';
import { openInAppFound } from './search-facts';
import type { DesktopSettingsSearchEntry } from './types';

/**
 * Search entries for the connections, git, terminal, files, browser, Code
 * Graph tabs.
 * `scrollTo` names the row's control (or the row, for a list) on the tab.
 * Rows that show only in some states (the GitHub app row, the token field,
 * Code Graph behind its flag, apps not on this computer) open the tab at its
 * top when their control is not there.
 */
export const TOOLS_SEARCH_ENTRIES: readonly DesktopSettingsSearchEntry[] = [
  {
    id: 'connections-github-device',
    label: 'GitHub',
    tabId: 'connections',
    keywords: 'gh cli git log in sign in login change account',
    scrollTo: 'auth-panel-github',
  },
  {
    id: 'connections-github-cloud',
    label: 'GitHub account',
    tabId: 'connections',
    keywords: 'cloud projects code review approvals repositories link',
    scrollTo: 'github-cloud-account',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'connections-github-app',
    label: 'GitHub app',
    tabId: 'connections',
    keywords: 'install cloud projects',
    // The app row shows only while an install is pending: land on the
    // account card that holds it.
    scrollTo: 'github-cloud-account',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'connections-github-review-approvals',
    label: 'AI review approvals',
    tabId: 'connections',
    keywords: 'code reviews approve pull requests minimum score',
    // The switch shows only once GitHub is connected and reviews are
    // offered: land on the account card that holds it.
    scrollTo: 'github-cloud-account',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'connections-github-method',
    label: 'Login method',
    tabId: 'connections',
    keywords: 'github cli managed personal access token',
    scrollTo: 'auth-panel-github-method-select',
  },
  {
    id: 'connections-github-pat',
    label: 'Personal access token',
    tabId: 'connections',
    keywords: 'github pat api key token',
    // The token field shows only for the token method: land on the
    // method.
    scrollTo: 'auth-panel-github-method-select',
  },
  {
    id: 'connections-linear',
    label: 'Linear',
    tabId: 'connections',
    keywords: 'api key token issues tickets',
    scrollTo: 'settings-linear-token-input',
  },
  {
    id: 'git-clone-protocol',
    label: 'Clone with',
    tabId: 'git',
    keywords: 'Repositories and branches https ssh organization projects',
    scrollTo: 'settings-git-clone-protocol',
  },
  {
    id: 'git-branch-prefix',
    label: 'Branch name prefix',
    tabId: 'git',
    keywords: 'Repositories and branches github username',
    scrollTo: 'settings-git-branch-prefix-mode',
  },
  {
    id: 'git-branch-custom-prefix',
    label: 'Custom prefix',
    tabId: 'git',
    keywords: 'Repositories and branches branch name prefix',
    // The field shows only for a custom prefix: land on the choice.
    scrollTo: 'settings-git-branch-prefix-mode',
  },
  {
    id: 'git-stack-children',
    label: 'Stack child branches',
    tabId: 'git',
    keywords: 'Repositories and branches stacked nested group',
    scrollTo: 'settings-git-group-child-branches-toggle',
  },
  {
    id: 'git-delete-merged',
    label: 'Delete fully merged branches on archive',
    tabId: 'git',
    keywords: 'Repositories and branches cleanup',
    scrollTo: 'settings-git-delete-branch-on-archive-toggle',
  },
  {
    id: 'git-display-names',
    label: 'Built-in rules',
    tabId: 'git',
    keywords: 'Branch display names mapping rules sidebar',
    scrollTo: 'settings-git-display-names',
  },
  {
    id: 'git-display-add',
    label: 'Add rule',
    tabId: 'git',
    keywords: 'Branch display names custom mapping regex',
    scrollTo: 'settings-git-display-add',
  },
  {
    id: 'git-writing-branches',
    label: 'Branch names',
    tabId: 'git',
    keywords: 'Writing instructions branch naming instructions',
    scrollTo: 'settings-git-branch-naming-instructions',
  },
  {
    id: 'git-writing-commits',
    label: 'Commit messages',
    tabId: 'git',
    keywords: 'Writing instructions commit instructions',
    scrollTo: 'settings-git-commit-instructions',
  },
  {
    id: 'git-writing-prs',
    label: 'Pull requests',
    tabId: 'git',
    keywords: 'Writing instructions pr instructions titles descriptions',
    scrollTo: 'settings-git-pr-instructions',
  },
  {
    id: 'git-review-commit-message',
    label: 'Review commit message',
    tabId: 'git',
    keywords: 'Commits and pull requests',
    scrollTo: 'settings-git-review-commit-message-toggle',
  },
  {
    id: 'git-split-pr',
    label: 'Split PR',
    tabId: 'git',
    keywords: 'Commits and pull requests stacked',
    scrollTo: 'split-pr-enabled-toggle',
  },
  {
    id: 'git-split-pr-threshold',
    label: 'Split PR threshold',
    tabId: 'git',
    keywords: 'Commits and pull requests changed lines',
    // The field shows only while Split PR is on: land on that switch.
    scrollTo: 'split-pr-enabled-toggle',
  },
  {
    id: 'git-resolve',
    label: 'Agent rebase and auto stash resolution',
    tabId: 'git',
    keywords: 'Commits and pull requests conflicts autostash',
    scrollTo: 'settings-git-agent-rebase-toggle',
  },
  {
    id: 'git-merge-queue',
    label: 'Agent handles the merge queue',
    tabId: 'git',
    keywords: 'Merge queue eviction handling agent merge',
    scrollTo: 'settings-git-merge-queue-agent-handling',
  },
  {
    id: 'terminal-shells',
    label: 'Shells',
    tabId: 'terminal',
    keywords: 'zsh bash fish powershell default shell',
    scrollTo: 'terminal-settings-shells',
  },
  {
    id: 'environment-terminal-presets',
    label: 'Presets',
    tabId: 'terminal',
    keywords:
      'Presets and environments command tui icon saved presets new preset',
    scrollTo: 'terminal-preset-add',
  },
  {
    id: 'terminal-environments',
    label: 'Environments',
    tabId: 'terminal',
    keywords:
      'Presets and environments environment variables secrets new environment',
    scrollTo: 'environments-new-environment',
  },
  {
    id: 'terminal-environments-global-defaults',
    label: 'Global defaults',
    tabId: 'terminal',
    keywords: 'environments global runtime defaults agent workflow runtime',
    scrollTo: 'environments-open-global-defaults',
  },
  {
    id: 'environment-auto-save',
    label: 'Auto save',
    tabId: 'files',
    keywords: 'editor autosave',
    scrollTo: 'settings-files-auto-save',
  },
  {
    id: 'advanced-code-graph-availability',
    label: 'Code Graph',
    tabId: 'code-graph',
    keywords: 'index symbols availability selected projects',
    scrollTo: 'settings-files-code-graph',
    shown: (facts) => facts.codeGraph,
  },
  {
    id: 'environment-do-not-index',
    label: 'Built-in patterns',
    tabId: 'files',
    keywords: 'Do not index globs ignore search node_modules',
    scrollTo: 'settings-files-do-not-index-builtins',
  },
  {
    id: 'files-index-add',
    label: 'Add pattern',
    tabId: 'files',
    keywords: 'Do not index custom glob',
    scrollTo: 'settings-files-do-not-index-add',
  },
  {
    id: 'files-labels',
    label: 'Labels',
    tabId: 'files',
    keywords: 'labels tests documentation changed files review changes',
    scrollTo: 'settings-files-labels-section',
  },
  {
    id: 'environment-file-labels',
    label: 'Add label',
    tabId: 'files',
    keywords: 'Labels changed files',
    scrollTo: 'file-labels-add-label',
  },
  {
    id: 'agents-plan-detection',
    label: 'Built-in rules',
    tabId: 'files',
    keywords: 'Plan files plan detection rules',
    scrollTo: 'settings-plan-detection-builtins',
  },
  {
    id: 'files-plan-add',
    label: 'Add rule',
    tabId: 'files',
    keywords: 'Plan files plan detection include exclude',
    scrollTo: 'settings-plan-detection-add-rule',
  },
  {
    id: 'files-open-in',
    label: 'Open in',
    tabId: 'files',
    keywords:
      'applications apps editor terminal open dropdown git gui github desktop',
    scrollTo: 'settings-tab-applications',
  },
  {
    id: 'files-open-finder',
    label: 'Finder',
    tabId: 'files',
    keywords: 'Open in file manager',
    scrollTo: 'settings-files-open-toggle-finder',
    shown: openInAppFound('finder'),
  },
  {
    id: 'files-open-vscode',
    label: 'VS Code',
    tabId: 'files',
    keywords: 'Open in editor',
    scrollTo: 'settings-files-open-toggle-vscode',
    shown: openInAppFound('vscode'),
  },
  {
    id: 'files-open-cursor',
    label: 'Cursor',
    tabId: 'files',
    keywords: 'Open in editor',
    scrollTo: 'settings-files-open-toggle-cursor',
    shown: openInAppFound('cursor'),
  },
  {
    id: 'files-open-terminal',
    label: 'iTerm',
    tabId: 'files',
    keywords: 'Open in terminal',
    scrollTo: 'settings-files-open-toggle-iterm2',
    shown: openInAppFound('iterm2'),
  },
  {
    id: 'browser-open-links',
    label: 'Open links in the built-in browser',
    tabId: 'browser',
    keywords: 'external chrome safari',
    scrollTo: 'settings-browser-open-app-links-in-built-in-browser',
  },
  {
    id: 'browser-default',
    label: `Make ${brandText.appName} your default browser`,
    tabId: 'browser',
    keywords: 'system default',
    scrollTo: 'settings-browser-use-as-system-default',
  },
  {
    id: 'browser-local-only',
    label: 'Only allow local sites',
    tabId: 'browser',
    keywords: 'localhost restrict',
    scrollTo: 'settings-browser-local-servers-only',
  },
  {
    id: 'browser-search',
    label: 'Search engine',
    tabId: 'browser',
    keywords: 'address bar google duckduckgo bing your search engines',
    scrollTo: 'settings-browser-search-engine-select',
  },
  {
    id: 'browser-profiles',
    label: 'Profiles',
    tabId: 'browser',
    keywords: 'profiles new profile logins',
    scrollTo: 'browser-profile-new',
  },
];
