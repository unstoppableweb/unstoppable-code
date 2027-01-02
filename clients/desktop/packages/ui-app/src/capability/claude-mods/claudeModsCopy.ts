import type {
  ClaudeModsUpdateErrorCode,
  ClaudeProjectServers,
} from '@canopy/protocol/claude-mods';
import { claudeModsSkippedPluginName } from '@canopy/ui-shared/components';

export const CLAUDE_MODS_COPY = {
  admissionLabel: 'Allow in Claude chats',
  admissionDescription:
    'Changes apply to Claude chats from their next message.',
  killSwitchTitle: 'Mods',
  killSwitchLabel: 'Turn off every Mod',
  killSwitchDescription:
    'Turns off every Mod in Claude chats this app starts. Hooks in your own Claude settings keep running. If Claude offers to turn on a Mod in a terminal chat, that choice is yours there.',
  killSwitchRowDescription:
    'In Claude chats this app starts. Hooks in your own Claude settings keep running.',
  unnamedMod: 'A Mod',
  composerRead: 'read your draft',
  composerFill: 'filled your draft',
  composerCopy: 'Copied text to your clipboard',
  status: {
    changed:
      'This plugin changed after you allowed its Mod. The Mod stays off until you allow it again.',
    unavailable: "This app can't read this plugin's Mod, so it stays off.",
    modsDisabled: 'Every Mod is turned off in Claude settings.',
    authorityUnreadable:
      "Your Mod preferences can't be read, so every Mod stays off and changes are paused.",
  },
} as const;

function pluginsText(names: readonly string[]): string {
  const [name = '', ...others] = names;
  return others.length === 0 ? `“${name}”` : `${names.length} plugins`;
}

function serversText({
  servers,
  runsHooks,
}: Pick<ClaudeProjectServers, 'servers' | 'runsHooks'>): string {
  const listed = servers
    .map(({ name, command, helper }) => {
      const programs = [
        ...(command ? [command] : []),
        ...(helper ? [`helper program ${helper}`] : []),
      ].join(', ');
      return programs === '' ? name : `${name} (${programs})`;
    })
    .join(', ');
  return `${servers.length === 1 ? 'Server' : 'Servers'}: ${listed}. Arguments and other settings aren't shown.${
    runsHooks ? ' It also runs the hooks its marketplace adds.' : ''
  }`;
}

export const CLAUDE_PROJECT_SERVERS_COPY = {
  title: (names: readonly string[], project: string): string =>
    names.length === 1
      ? `Allow the servers of ${pluginsText(names)} in ${project}?`
      : `Allow the servers of ${names.length} plugins in ${project}?`,
  message: (
    count: number,
    folder: string,
    onAnotherComputer: boolean,
  ): string => {
    const [it, its] = count === 1 ? ['it', 'its'] : ['them', 'their'];
    const where = onAnotherComputer
      ? 'the computer this chat runs on'
      : 'this computer';
    return `Only the project in ${folder} turns ${it} on. Claude chats that run in the background service keep ${it} off until you say yes. If you allow ${it}, ${its} server programs start on ${where}. Your yes covers the plugin's own files, not other programs those servers run, such as a script in the project.`;
  },
  allowedTitle: (names: readonly string[], project: string): string =>
    `${names.length === 1 ? pluginsText(names) : `${names.length} plugins`} allowed in ${project}`,
  allowedMessage:
    'In chats that run in the background service, the servers start from your next message, or once running background work ends.',
  allowedRow: 'Allowed',
  changed: 'Changed since you answered',
  servers: serversText,
  allow: 'Allow',
  refuse: "Don't allow",
  allowLabel: (pluginId: string): string =>
    `Allow the servers of ${claudeModsSkippedPluginName(pluginId)}`,
  refuseLabel: (pluginId: string): string =>
    `Don't allow the servers of ${claudeModsSkippedPluginName(pluginId)}`,
  changedWhileAsking:
    'This plugin changed since the question was shown. Check it, then answer again.',
  gone: "The project no longer turns this plugin on, or the plugin can't be checked.",
  unreadable:
    "Your answers can't be read right now, so the background service keeps the servers off. Try again later.",
  settingLabel: (name: string): string => `Allow the servers of ${name}`,
  settingDescription: ({
    folder,
    answer,
  }: Pick<ClaudeProjectServers, 'folder' | 'answer'>): string =>
    answer === 'refused'
      ? `Off in every Claude chat of the project in ${folder}, from its next message.`
      : `In Claude chats of the project in ${folder} that run in the background service.`,
  changedLater:
    'The plugin changed since you answered, so these chats keep it off until you allow it again.',
  unavailable:
    "The project doesn't turn this plugin on right now, you turned it on yourself, or it can't be checked.",
} as const;

export const AGENT_SETTINGS_COPY = {
  title: (project: string | undefined): string =>
    `Use the changed agent settings of ${project ?? 'this project'}?`,
  message:
    "These files can make an agent run commands. They changed while an agent step was working in this project, or afterwards, and we can't tell who changed them. Look at them first. Until you allow them, Claude runs without this project's agent settings and keeps only its deny and ask rules. Codex doesn't start here while files in .codex are listed.",
  unsearched:
    "Some folders of this project couldn't be checked, so Claude keeps running without its agent settings.",
  kinds: { new: 'New', changed: 'Changed', removed: 'Removed' },
  allow: 'Allow',
  changedWhileAsking:
    'A file changed since the question was shown. Look at the files again, then answer.',
} as const;

export const CLAUDE_MODS_UPDATE_ERROR_COPY: Record<
  ClaudeModsUpdateErrorCode | 'request-failed',
  string
> = {
  'flag-off': "Mod controls aren't available right now.",
  'invalid-input': "Couldn't apply this change. Try again.",
  'plugin-not-found': "Couldn't find this plugin. It may have been removed.",
  'plugin-ambiguous':
    "More than one installed plugin has this name, so its Mod can't be changed here.",
  'not-a-mod': 'This plugin no longer has a Mod.',
  'plugin-unreadable': "Couldn't read this plugin's Mod. Try again.",
  'digest-changed':
    'This plugin changed since you opened it. Review it, then allow it again.',
  'authority-unreadable':
    "Your Mod preferences can't be read. Try again when they're available.",
  'save-failed': "Couldn't save the change. Try again.",
  'save-outcome-unknown':
    "Couldn't confirm the change was saved. Check the switch and try again.",
  'request-failed': "Couldn't send the change. Try again.",
};
