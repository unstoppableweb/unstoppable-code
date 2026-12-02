import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import type { DesktopSettingsSearchEntry } from './types';

/**
 * Search entries for the notifications tab. The promotional rows are left
 * out: they show only while the activation journey runs, and an entry for a
 * hidden row would open the tab with nothing to bring into view.
 */
export const NOTIFICATIONS_SEARCH_ENTRIES: readonly DesktopSettingsSearchEntry[] =
  [
    {
      id: 'notifications-in-app',
      label: 'In the app',
      tabId: 'notifications',
      keywords: 'Show notifications banners toast alert popup in-app',
      scrollTo: 'notifications-toggle-in-app-enabled',
    },
    {
      id: 'notifications-os',
      label: 'On this computer',
      tabId: 'notifications',
      keywords:
        'Show notifications system desktop native macos windows background',
      scrollTo: 'notifications-toggle-master',
    },
    {
      id: 'notifications-os-sound',
      label: 'Sound',
      tabId: 'notifications',
      keywords: 'Show notifications audio chime mute default sound',
      // The dropdown shows only while "On this computer" is on, so land on
      // the switch that holds it.
      scrollTo: 'notifications-toggle-master',
    },
    {
      id: 'notifications-push',
      label: 'On your phone',
      tabId: 'notifications',
      keywords: 'Show notifications phone mobile push devices',
      scrollTo: 'account-push-toggle',
      shown: (facts) => facts.hostedAccount,
    },
    {
      id: 'notify-chats',
      label: CHAT_UNIT_LABEL_PLURAL,
      tabId: 'notifications',
      keywords: 'Notify me about chat agent finished needs input',
      scrollTo: 'notifications-kind-toggle-chats',
    },
    {
      id: 'notify-git',
      label: 'Git',
      tabId: 'notifications',
      keywords: 'Notify me about git commit push pull request pr',
      scrollTo: 'notifications-kind-toggle-git',
    },
    {
      id: 'notify-runs',
      label: 'Runs',
      tabId: 'notifications',
      keywords: 'Notify me about script hook terminal workflow pipeline',
      scrollTo: 'notifications-kind-toggle-runs',
    },
    {
      id: 'notify-comments',
      label: 'Comments',
      tabId: 'notifications',
      keywords: 'Notify me about run comment reply shared',
      scrollTo: 'notifications-kind-toggle-comments',
    },
    {
      id: 'notify-digest',
      label: 'Work digest',
      tabId: 'notifications',
      keywords: 'Email digests summary daily weekly monthly',
      scrollTo: 'account-work-digest-toggle',
      shown: (facts) => facts.hostedAccount && facts.digests,
    },
    {
      id: 'notify-past-digests',
      label: 'Past digests',
      tabId: 'notifications',
      keywords: 'Email digests archive history',
      scrollTo: 'account-view-digests-link',
      shown: (facts) => facts.hostedAccount && facts.digests,
    },
    {
      id: 'notifications-update-emails',
      label: 'Updates to installed items',
      tabId: 'notifications',
      keywords:
        "Email mail updates to things I've installed skill workflow install",
      scrollTo: 'install-update-emails-toggle',
      shown: (facts) => facts.hostedAccount && facts.installUpdateEmails,
    },
    {
      id: 'notifications-artifact-share-emails',
      label: 'Artifacts shared with me',
      tabId: 'notifications',
      keywords: 'Email mail artifacts shared with me team organization share',
      scrollTo: 'artifact-share-emails-toggle',
      shown: (facts) => facts.hostedAccount && facts.artifactShareEmails,
    },
  ];
