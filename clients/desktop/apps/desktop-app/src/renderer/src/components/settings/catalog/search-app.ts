import { COMPUTER_NAME_LABEL } from '@canopy/protocol/ui-labels';
import { brandText } from '@/lib/brand';
import {
  COMMAND_DEFINITIONS,
  commandNamesOrchestrator,
  namedCommand,
  type CommandId,
} from '@/lib/keyboardShortcuts';
import { SHORTCUT_SECTIONS } from '../keyboardShortcutSections';
import type { DesktopSettingsSearchEntry } from './types';

const LABS_PAGE_COMMAND_IDS: ReadonlySet<CommandId> = new Set<CommandId>([
  'navigate-audit',
  'navigate-statistics',
  'stash-prompt',
]);

const SHORTCUT_ENTRIES: readonly DesktopSettingsSearchEntry[] =
  SHORTCUT_SECTIONS.flatMap((section) =>
    section.commandIds
      .filter((commandId) => !LABS_PAGE_COMMAND_IDS.has(commandId))
      .flatMap((commandId) => {
        const command = COMMAND_DEFINITIONS.find(
          (entry) => entry.id === commandId,
        );
        if (!command) return [];
        return [
          {
            id: `shortcuts-${commandId}`,
            label: command.title,
            labelFor: ({ orchestratorName }) => ({
              label: namedCommand(command, orchestratorName).title,
              labelIsPrivate: commandNamesOrchestrator(
                commandId,
                orchestratorName,
              ),
            }),
            tabId: 'shortcuts',
            keywords: [section.title, 'shortcut', ...command.keywords].join(
              ' ',
            ),
            scrollTo: `shortcut-row-${commandId}`,
          },
        ];
      }),
  );

export const APP_SEARCH_ENTRIES: readonly DesktopSettingsSearchEntry[] = [
  {
    id: 'general-launch-at-login',
    label: `Open ${brandText.appName} when you log in`,
    tabId: 'advanced',
    keywords: 'This computer launch at login startup autostart boot',
    scrollTo: 'settings-canopy-launch-at-login',
    shown: (facts) => facts.launchAtLogin,
  },
  {
    id: 'general-dictation',
    label: 'Dictation',
    tabId: 'shortcuts',
    keywords:
      'This computer enable dictation voice on-device speech recognition permissions microphone speech model',
    scrollTo: 'settings-dictation',
    shown: (facts) => facts.dictation && !facts.voice,
  },
  {
    id: 'voice-dictation',
    label: 'Dictation',
    tabId: 'voice',
    keywords:
      'Voice enable dictation on-device speech recognition permissions microphone speech model',
    scrollTo: 'settings-dictation',
    shown: (facts) => facts.dictation && facts.voice,
  },
  {
    id: 'voice-picker',
    label: 'Voice',
    tabId: 'voice',
    keywords:
      'Speaking voice read aloud speaker text to speech narrator preview listen model ElevenLabs AI Credits',
    scrollTo: 'voice-picker-row',
    shown: (facts) => facts.voice,
  },
  {
    id: 'voice-speed',
    label: 'Speaking speed',
    tabId: 'voice',
    keywords: 'Read aloud rate pace faster slower',
    scrollTo: 'voice-speed-row',
    shown: (facts) => facts.voice,
  },
  {
    id: 'voice-models',
    label: 'Speech models',
    tabId: 'voice',
    keywords: 'Voice voices download remove offline Kokoro',
    scrollTo: 'voice-model-row',
    shown: (facts) => facts.voice,
  },
  {
    id: 'general-auto-update',
    label: 'Automatic updates',
    tabId: 'about',
    keywords:
      'About check for updates automatically download updates automatically notify',
    scrollTo: 'settings-version-and-updates',
  },
  {
    id: 'general-version',
    label: 'Version',
    tabId: 'about',
    keywords: 'About release build upgrade check for updates',
    scrollTo: 'settings-version-row',
  },
  {
    id: 'general-legal',
    label: 'Legal notices',
    tabId: 'about',
    keywords:
      'About terms of service privacy policy third-party marks open source notices licenses',
    scrollTo: 'settings-legal-notices-section',
  },
  {
    id: 'general-import-projects',
    label: 'Import projects',
    tabId: 'advanced',
    keywords: 'This computer import chats claude codex opencode',
    scrollTo: 'settings-canopy-import-projects',
  },
  {
    id: 'general-tips',
    label: 'Tips',
    tabId: 'about',
    keywords: 'About show tips again onboarding',
    scrollTo: 'settings-canopy-tips',
    shown: (facts) => facts.tips,
  },
  {
    id: 'general-feed-recording',
    label: 'Agents add to the Feed',
    tabId: 'permissions',
    keywords: 'Feed ledger entries record',
    scrollTo: 'settings-ledger-agent-recording',
    shown: (facts) => facts.ledger,
  },
  {
    id: 'general-color-mode',
    label: 'Color mode',
    tabId: 'appearance',
    keywords: 'dark light system theme',
    scrollTo: 'settings-color-mode-row',
  },
  {
    id: 'general-theme',
    label: 'Theme',
    tabId: 'appearance',
    keywords: 'colors accent palette cobalt dusk lime ocean retro neo forest',
    scrollTo: 'settings-theme-row',
  },
  {
    id: 'general-interface-scale',
    label: 'Interface scale',
    tabId: 'appearance',
    keywords: 'zoom size font bigger smaller',
    scrollTo: 'settings-ui-scale-row',
  },
  {
    id: 'general-chat-detail',
    label: 'Chat detail',
    tabId: 'appearance',
    keywords:
      'transcript density tool calls steps default compact grouped detailed',
    scrollTo: 'settings-chat-detail-row',
  },
  {
    id: 'shortcuts-global',
    label: 'Open the app from anywhere',
    tabId: 'shortcuts',
    keywords: 'System-wide global shortcut focus bring to front',
    scrollTo: 'settings-global-focus-shortcut',
  },
  ...SHORTCUT_ENTRIES,
  {
    id: 'privacy-everything-sent',
    label: 'See everything that leaves your device',
    tabId: 'privacy',
    keywords: 'data collection network hosted services',
    scrollTo: 'usage-data-hosted-services-link',
    shown: (facts) => facts.telemetrySharing && facts.hostedServicesLink,
  },
  {
    id: 'privacy-usage',
    label: 'Usage analytics',
    tabId: 'privacy',
    keywords:
      'usage data analytics telemetry active use count personalized feature rollouts',
    scrollTo: 'usage-data-row-productAnalytics',
    shown: (facts) => facts.telemetrySharing,
  },
  {
    id: 'privacy-session-recordings',
    label: 'Session recordings',
    tabId: 'privacy',
    keywords: 'replay',
    scrollTo: 'usage-data-row-sessionReplay',
    shown: (facts) => facts.telemetrySharing,
  },
  {
    id: 'privacy-error-reports',
    label: 'Error reports',
    tabId: 'privacy',
    keywords: 'crash diagnostics',
    scrollTo: 'usage-data-row-errorReports',
    shown: (facts) => facts.telemetrySharing,
  },
  {
    id: 'privacy-skill-safety',
    label: 'Skill safety check',
    tabId: 'privacy',
    keywords: 'skills risk safety service',
    scrollTo: 'usage-data-row-skillSafetyCheck',
    shown: (facts) => facts.telemetrySharing,
  },
  {
    id: 'privacy-share-activity',
    label: 'Share activity',
    tabId: 'privacy',
    keywords:
      'all activity sync status usage metadata plans session summaries transcripts telemetry sharing',
    scrollTo: 'telemetry-sharing-share-activity',
    shown: (facts) => facts.telemetrySharing,
  },
  {
    id: 'remote-computer-name',
    label: COMPUTER_NAME_LABEL,
    tabId: 'remote',
    keywords: 'remote control rename device host name hostname',
    scrollTo: 'settings-remote-access-computer-name-row',
    shown: (facts) => facts.remoteSignedIn,
  },
  {
    id: 'remote-allow-incoming',
    label: 'Allow your other devices to control this computer',
    tabId: 'remote',
    keywords: 'remote control phone mobile web access pairing',
    scrollTo: 'settings-remote-access-allow-row',
    shown: (facts) => facts.remoteSignedIn,
  },
  {
    id: 'remote-allow-updates',
    label: 'Let computers that control this one update it',
    tabId: 'remote',
    keywords: 'remote control updates install',
    scrollTo: 'settings-remote-access-allow-updates-row',
    shown: (facts) => facts.remoteSignedIn,
  },
  {
    id: 'remote-sync-lists',
    label: 'Sync lists to the web',
    tabId: 'remote',
    keywords: 'remote control inventory plugins mcp workflows pipelines',
    scrollTo: 'settings-remote-access-inventory-sync-row',
    shown: (facts) => facts.remoteSignedIn,
  },
  {
    id: 'remote-devices',
    label: 'Devices that can control this computer',
    tabId: 'remote',
    keywords: 'remote control pair a device paired devices',
    scrollTo: 'settings-remote-access-controllers',
    shown: (facts) => facts.remoteSignedIn,
  },
  {
    id: 'remote-computers',
    label: 'Computers you can control',
    tabId: 'remote',
    keywords: 'remote control add a computer computers',
    scrollTo: 'settings-remote-access-hosts',
    shown: (facts) => facts.remoteSignedIn,
  },
];
