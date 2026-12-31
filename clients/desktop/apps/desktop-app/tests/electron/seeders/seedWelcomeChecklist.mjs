import { seedUserPreferences } from './seedUserPreferences.mjs';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedWelcomeChecklist({
  fresh = false,
  dismissedEntry,
  pendingEntry,
  pendingEntries = [],
  enabledPlugins = [],
  startedChat = false,
  roles = fresh ? [] : ['software-engineer'],
  legacyDismissed = false,
  retired = false,
  exhausted = false,
  legacyNotifications,
} = {}) {
  if (legacyDismissed) {
    const ignored = [
      ['retired', retired],
      ['pendingEntry', pendingEntry !== undefined],
      ['pendingEntries', pendingEntries.length > 0],
      ['dismissedEntry', dismissedEntry !== undefined],
      ['exhausted', exhausted],
      ['legacyNotifications', legacyNotifications !== undefined],
    ]
      .filter(([, set]) => set)
      .map(([name]) => name);
    if (ignored.length > 0) {
      throw new Error(
        `seedWelcomeChecklist: legacyDismissed seeds no module state, so ${ignored.join(', ')} cannot apply. Drop legacyDismissed or drop those options.`,
      );
    }
  }
  const at = '2026-09-01T12:00:00.000Z';
  const ids = [
    'focus-shortcut',
    'launch-at-login',
    'add-repo',
    'github',
    'agent-connections',
    'import-projects',
    'plugin:universal:google',
    'plugin:universal:slack',
    'plugin:universal:notion',
    'plugin:universal:datadog',
    ...(exhausted
      ? ['github', 'linear', 'generic-dev'].flatMap((tool) =>
          Array.from(
            { length: tool === 'linear' ? 4 : 5 },
            (_, index) => `advanced:${tool}:${index}`,
          ),
        )
      : []),
  ];
  const userDataDir = seedUserPreferences({
    roles,
    enabledPlugins,
    preferences: {
      ...(legacyDismissed
        ? { onboardingCompleted: [], homeOnboardingDismissedAt: at }
        : {
            homeOnboardingSuggestions: {
              startedAt: at,
              ...(retired ? { retiredAt: at } : {}),
              entries: {
                ...(fresh
                  ? {}
                  : Object.fromEntries(
                      ids.map((id) => [
                        id,
                        id === pendingEntry || pendingEntries.includes(id)
                          ? {}
                          : id === dismissedEntry
                            ? { dismissedAt: at }
                            : { completedAt: at },
                      ]),
                    )),
                ...(legacyNotifications === undefined
                  ? {}
                  : {
                      notifications:
                        legacyNotifications === 'dismissed'
                          ? { dismissedAt: at }
                          : { completedAt: at },
                    }),
              },
            },
          }),
    },
  });
  if (startedChat)
    writeJson(path.join(userDataDir, 'onboarding-checklist.json'), {
      version: 1,
      updatedAt: at,
      completedItems: { 'start-chat': at },
      dismissedAt: null,
      snoozedUntil: null,
      providersNotUsed: [],
    });
  return userDataDir;
}
