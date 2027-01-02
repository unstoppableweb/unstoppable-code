import { ImageThumbnail } from '@canopy/ui-shared/components';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  PanelAddTabMenuView,
  type PanelAddTabMenuViewEntry,
} from '@canopy/ui-shared/components/panels';
import { CHAT_UNIT_LABEL, type PanelKind } from '@canopy/protocol';
import type {
  TerminalPreset,
  TerminalShellProfile,
  TerminalShellProfileId,
} from '@canopy/desktop-shared/types';
import {
  WorkflowsIcon,
  BarChart4BarsIcon,
  ChatIcon,
  DataUsageIcon,
  FilesIcon,
  SettingsIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  addChatPanelToGroup,
  addEmptyFileTabPanelToGroup,
} from '@/lib/panels/addChatPanel';
import {
  getCachedTerminalShellProfiles,
  getCachedTerminalPanelPreferences,
  loadTerminalPanelPreferences,
  loadTerminalShellProfiles,
} from '@/lib/terminalShellProfiles';
import {
  getAuxPanelLayoutOwnerKey,
  isAuxPanelLayoutKey,
} from '@/stores/panelLayoutStore';
import {
  isPairedComputerTask,
  pairedTaskHidesPanelKind,
} from '@/lib/panels/paired-computer-support';
import { usePairedTerminalUpdateLabel } from '@/components/terminal/usePairedTerminalStatus';
import {
  listAddablePanels,
  type AddablePanelEntry,
} from '@/lib/panels/registry';
import { LoadingSpinner } from '@/components/shared/loading';
import {
  createBrowserPanel,
  createTerminalPanel,
} from '@/lib/panels/panel-creation-actions';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  TerminalDefaultShellNote,
  TERMINAL_DEFAULT_SHELL_TOOLTIP,
} from '@/components/terminal/TerminalDefaultShellNote';
import { useTerminalPresetColorMode } from '@/hooks/useTerminalPresetColorMode';
import { resolveTerminalPresetImageDataUrl } from '@/lib/terminalPresetIcons';
import { usePlansAddMenuSection } from './usePlansAddMenuSection';
import {
  openSubagentsPanel,
  type SubagentPanelScope,
} from '@/lib/panels/subagent-panel-open';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotWorkPanelInGroup } from '@/lib/panels/open-bot-work-panel';
import { earlyAccessTitle } from '@/lib/earlyAccessTitles';
import { BrowserProfileDot } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BrowserProfileRecord,
  BrowserProfileSelection,
} from '@canopy/protocol/browser-profiles';
import {
  collidingProfileNames,
  compareProfileNames,
  profileNameQualifier,
} from '@/lib/browserProfileNames';

export interface PanelAddTabMenuProps {
  opensChatPanel?: boolean;
  groupId: string;
  worktreeKey: string;
  onSelect: (
    kind: PanelKind,
    opts?: {
      readonly instance?: Readonly<Record<string, string>>;
      readonly title?: string;
    },
  ) => void;
  onClose: () => void;
  excludeKinds?: readonly PanelKind[];
  onNewChat?: (groupId: string) => void;
}

const PAIRED_SHELL: TerminalShellProfile = {
  id: 'default',
  label: 'Terminal',
  isDefault: true,
};

function entryTestId(entry: AddablePanelEntry): string {
  const suffix =
    entry.instance?.sectionId ??
    entry.instance?.variant ??
    entry.instance?.chatTabId ??
    entry.instance?.chatId ??
    entry.instance?.fileTabId;
  return suffix !== undefined
    ? `panel-add-menu-item-${entry.kind}-${suffix}`
    : `panel-add-menu-item-${entry.kind}`;
}

function subagentPanelScopeForLayoutKey(
  layoutKey: string,
): SubagentPanelScope | null {
  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  const separator = ownerKey.indexOf('/');
  if (separator <= 0 || separator === ownerKey.length - 1) return null;
  return {
    projectId: ownerKey.slice(0, separator),
    worktreeId: ownerKey.slice(separator + 1),
  };
}

export function PanelAddTabMenu({
  opensChatPanel,
  groupId,
  worktreeKey,
  onSelect,
  onClose,
  excludeKinds,
  onNewChat,
}: PanelAddTabMenuProps): JSX.Element {
  const terminalPresetColorMode = useTerminalPresetColorMode();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setAnchor(anchorRef.current?.parentElement ?? null);
  }, []);

  const handleNewChat = (): void => {
    if (onNewChat !== undefined) {
      onNewChat(groupId);
      return;
    }
    addChatPanelToGroup(worktreeKey, groupId);
  };

  const handleNewFileTab = (): void => {
    addEmptyFileTabPanelToGroup(worktreeKey, groupId);
  };

  const [browserAddBusy, setBrowserAddBusy] = useState(false);
  const [terminalProfiles, setTerminalProfiles] = useState<
    TerminalShellProfile[]
  >(() => getCachedTerminalShellProfiles() ?? []);
  const [terminalPreferences, setTerminalPreferences] = useState(
    () =>
      getCachedTerminalPanelPreferences() ?? {
        revision: 0,
        disabledTerminalShellProfileIds: [],
        terminalPresets: [],
      },
  );
  const [terminalAddBusy, setTerminalAddBusy] = useState<string | null>(null);

  useEffect(() => {
    let canceled = false;
    void Promise.all([
      loadTerminalShellProfiles(),
      loadTerminalPanelPreferences(),
    ]).then(([profiles, preferences]) => {
      if (canceled) return;
      setTerminalProfiles(profiles);
      setTerminalPreferences(preferences);
    });
    return (): void => {
      canceled = true;
    };
  }, []);

  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const pairedTask = isPairedComputerTask(ownerKey.split('/', 1)[0]);
  const terminalUpdate = usePairedTerminalUpdateLabel(ownerKey);
  const offersBrowserProfiles =
    !excludeKinds?.includes('browser') &&
    !isAuxPanelLayoutKey(worktreeKey) &&
    !pairedTask;
  const [namedProfiles, setNamedProfiles] = useState<BrowserProfileRecord[]>(
    [],
  );
  useEffect(() => {
    if (!offersBrowserProfiles) return;
    let canceled = false;
    window.api.browser.profiles
      .list({ named: true })
      .then((page) => {
        if (!canceled)
          setNamedProfiles([...page.profiles].sort(compareProfileNames));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      canceled = true;
    };
  }, [offersBrowserProfiles]);
  const offersTerminal =
    !excludeKinds?.includes('terminal') &&
    !pairedTaskHidesPanelKind(ownerKey, 'terminal');
  const terminalShellRows = useMemo(() => {
    if (pairedTask) return [{ profile: PAIRED_SHELL, label: 'Terminal' }];
    return terminalProfiles
      .map((profile) => ({
        profile,
        label: profile.label,
      }))
      .filter(
        ({ profile }) =>
          !terminalPreferences.disabledTerminalShellProfileIds.includes(
            profile.id,
          ),
      );
  }, [
    pairedTask,
    terminalPreferences.disabledTerminalShellProfileIds,
    terminalProfiles,
  ]);

  const enabledTerminalPresets = useMemo(
    () =>
      pairedTask
        ? []
        : terminalPreferences.terminalPresets.filter(
            (preset) => preset.enabled,
          ),
    [pairedTask, terminalPreferences.terminalPresets],
  );

  const handleAddTerminal = (
    busyKey: string,
    terminalProfileId: TerminalShellProfileId,
    title: string,
    command?: string,
  ): void => {
    if (terminalAddBusy !== null) return;
    setTerminalAddBusy(busyKey);
    const ownerDocument = anchor?.ownerDocument;
    const pickedRow = ownerDocument?.activeElement ?? null;
    void (async (): Promise<void> => {
      try {
        const added = await createTerminalPanel(
          worktreeKey,
          groupId,
          terminalProfileId,
          title,
          command,
          ownerDocument,
        );
        if (!added) {
          onClose();
          return;
        }
        const active = ownerDocument?.activeElement ?? null;
        if (active === pickedRow || active === ownerDocument?.body) {
          anchor?.querySelector<HTMLButtonElement>('button')?.focus();
        }
        onClose();
      } finally {
        setTerminalAddBusy(null);
      }
    })();
  };

  const terminalPresetIcon = (preset: TerminalPreset): JSX.Element => {
    if (preset.icon?.kind === 'image') {
      const dataUrl = resolveTerminalPresetImageDataUrl(
        preset.icon,
        terminalPresetColorMode,
      );
      if (!dataUrl) return <TerminalIcon />;
      return <ImageThumbnail variant="menu-icon" src={dataUrl} alt="" />;
    }
    if (preset.icon?.kind === 'character') {
      return <span className="text-s leading-none">{preset.icon.value}</span>;
    }
    return <TerminalIcon />;
  };

  const handleAddBrowser = (selection?: BrowserProfileSelection): void => {
    if (browserAddBusy || isAuxPanelLayoutKey(worktreeKey)) {
      return;
    }
    setBrowserAddBusy(true);
    void (async (): Promise<void> => {
      try {
        await createBrowserPanel(worktreeKey, groupId, selection);
        anchor?.querySelector<HTMLButtonElement>('button')?.focus();
        onClose();
      } finally {
        setBrowserAddBusy(false);
      }
    })();
  };

  const ledgerEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
  );

  const botWorkEnabled = useDesktopBotWorkEnabled();

  const entries = useMemo(() => {
    const catalog = listAddablePanels(worktreeKey, ledgerEnabled);
    return catalog.filter(
      (entry) =>
        !excludeKinds?.includes(entry.kind) &&
        (entry.kind !== 'bot-work' || botWorkEnabled),
    );
  }, [worktreeKey, excludeKinds, ledgerEnabled, botWorkEnabled]);
  const primaryEntries = entries.filter(
    (entry) =>
      (entry.kind !== 'activity-card' ||
        entry.instance?.sectionId === 'memory') &&
      entry.group === undefined,
  );
  const usageEntries = entries.filter((entry) => entry.group === 'usage');
  const automationsEntries = entries.filter(
    (entry) => entry.group === 'automations',
  );
  const sessionBreakdownEntries = entries.filter(
    (entry) => entry.group === 'session-breakdown',
  );
  const sectionEntries = entries.filter(
    (entry) =>
      entry.kind === 'activity-card' &&
      entry.instance?.sectionId !== 'memory' &&
      entry.instance?.sectionId !== 'plans',
  );
  const plansSection = usePlansAddMenuSection({
    worktreeKey,
    groupId,
    excludeKinds,
    onSelect,
    onClose,
  });

  const toViewEntry = (entry: AddablePanelEntry): PanelAddTabMenuViewEntry => {
    if (entry.kind === 'browser') {
      return {
        testId: entryTestId(entry),
        label: entry.label,
        icon: browserAddBusy ? <LoadingSpinner /> : entry.icon,
        onActivate: (): void => handleAddBrowser(),
        disabled: browserAddBusy,
        ariaBusy: browserAddBusy,
        keepOpenOnActivate: true,
      };
    }
    const label =
      entry.kind === 'chat' ||
      entry.kind === 'file-diff' ||
      entry.kind === 'session-breakdown'
        ? entry.label
        : earlyAccessTitle(entry.label);
    if (entry.kind === 'subagents') {
      return {
        testId: entryTestId(entry),
        label,
        icon: entry.icon,
        keepOpenOnActivate: true,
        onActivate: (): void => {
          const scope = subagentPanelScopeForLayoutKey(worktreeKey);
          if (scope === null) return;
          void openSubagentsPanel(scope, {
            intent: { groupId, layoutKey: worktreeKey },
          });
          onClose();
        },
      };
    }
    if (entry.kind === 'bot-work') {
      return {
        testId: entryTestId(entry),
        label,
        icon: entry.icon,
        keepOpenOnActivate: true,
        onActivate: (): void => {
          void openBotWorkPanelInGroup(worktreeKey, groupId).catch(
            reportClientAppError,
          );
          onClose();
        },
      };
    }
    return {
      testId: entryTestId(entry),
      label,
      icon: entry.icon,
      onActivate: (): void => {
        onSelect(
          entry.kind,
          entry.instance !== undefined
            ? { instance: entry.instance, title: entry.label }
            : undefined,
        );
      },
    };
  };

  const browserEntry = primaryEntries.find((entry) => entry.kind === 'browser');
  const collidingNames = collidingProfileNames(namedProfiles);
  const browserProfileSection =
    browserEntry !== undefined && namedProfiles.length > 0
      ? {
          id: 'browser-profile',
          label: 'Browser in shared profile',
          presentation: 'submenu' as const,
          icon: browserEntry.icon,
          entries: namedProfiles.map((profile): PanelAddTabMenuViewEntry => {
            const qualifier = profileNameQualifier(profile, collidingNames);
            return {
              key: profile.profileId,
              testId: 'panel-add-menu-item-browser-profile',
              label: profile.displayName,
              labelPrivate: true,
              accessory: qualifier ? (
                <span
                  className={`shrink-0 text-fg-tertiary ${REPLAY_MASK_CLASS}`}
                >
                  {qualifier}
                </span>
              ) : undefined,
              icon: browserAddBusy ? (
                <LoadingSpinner />
              ) : (
                <BrowserProfileDot
                  {...(profile.color ? { color: profile.color } : {})}
                />
              ),
              onActivate: (): void =>
                handleAddBrowser({
                  kind: 'named',
                  profileId: profile.profileId,
                }),
              disabled: browserAddBusy,
              ariaBusy: browserAddBusy,
              keepOpenOnActivate: true,
            };
          }),
        }
      : null;

  return (
    <>
      <span ref={anchorRef} className="hidden" aria-hidden="true" />
      {anchor !== null ? (
        <PanelAddTabMenuView
          anchor={anchor}
          groupId={groupId}
          entries={[
            ...(!excludeKinds?.includes('chat')
              ? [
                  {
                    testId: 'panel-add-menu-item-new-chat',
                    label: opensChatPanel
                      ? 'Open chat panel'
                      : `New ${CHAT_UNIT_LABEL}`,
                    icon: <ChatIcon />,
                    onActivate: handleNewChat,
                  },
                ]
              : []),
            ...(!excludeKinds?.includes('file-diff')
              ? [
                  {
                    testId: 'panel-add-menu-item-new-file',
                    label: 'File',
                    icon: <FilesIcon />,
                    onActivate: handleNewFileTab,
                  },
                ]
              : []),
            ...primaryEntries.map(toViewEntry),
          ]}
          sections={[
            ...(terminalUpdate !== null
              ? [
                  {
                    id: 'terminal',
                    label: 'Terminal',
                    presentation: 'submenu' as const,
                    icon: <TerminalIcon />,
                    entries: [
                      {
                        testId: 'panel-add-menu-item-terminal-update',
                        label: terminalUpdate,
                        icon: <TerminalIcon />,
                        onActivate: (): void => undefined,
                        disabled: true,
                      },
                    ],
                  },
                ]
              : []),
            ...(offersTerminal
              ? [
                  {
                    id: 'terminal',
                    label: 'Terminal',
                    presentation: 'submenu' as const,
                    icon: <TerminalIcon />,
                    entries: [],
                    subsections: [
                      {
                        id: 'shells',
                        label: 'Shells',
                        entries: terminalShellRows.map(
                          ({ profile, label }) => ({
                            testId: profile.isDefault
                              ? 'panel-add-menu-item-terminal'
                              : `panel-add-menu-item-terminal-${profile.id}`,
                            label,
                            accessory:
                              profile.isDefault && !pairedTask ? (
                                <TerminalDefaultShellNote testId="panel-add-menu-item-terminal-default-badge" />
                              ) : undefined,
                            tooltip:
                              profile.isDefault && !pairedTask
                                ? TERMINAL_DEFAULT_SHELL_TOOLTIP
                                : undefined,
                            icon:
                              terminalAddBusy === `shell:${profile.id}` ? (
                                <LoadingSpinner />
                              ) : (
                                <TerminalIcon />
                              ),
                            onActivate: (): void => {
                              handleAddTerminal(
                                `shell:${profile.id}`,
                                profile.id,
                                label,
                              );
                            },
                            disabled: terminalAddBusy !== null,
                            ariaBusy: terminalAddBusy === `shell:${profile.id}`,
                            keepOpenOnActivate: true,
                          }),
                        ),
                      },
                      {
                        id: 'presets',
                        label: 'Presets',
                        entries: enabledTerminalPresets.map((preset) => ({
                          key: preset.id,
                          testId: 'panel-add-menu-item-terminal-preset',
                          label: preset.name,
                          icon:
                            terminalAddBusy === `preset:${preset.id}` ? (
                              <LoadingSpinner />
                            ) : (
                              terminalPresetIcon(preset)
                            ),
                          onActivate: (): void => {
                            handleAddTerminal(
                              `preset:${preset.id}`,
                              preset.terminalProfileId,
                              preset.name,
                              preset.command,
                            );
                          },
                          disabled: terminalAddBusy !== null,
                          ariaBusy: terminalAddBusy === `preset:${preset.id}`,
                          keepOpenOnActivate: true,
                        })),
                      },
                    ],
                    footerEntries: [
                      {
                        testId: 'panel-add-menu-terminal-settings',
                        label: 'Settings',
                        icon: <SettingsIcon />,
                        onActivate: (): void => {
                          onClose();
                          useNavigationStore
                            .getState()
                            .openSettings('terminal');
                        },
                      },
                    ].filter(() => !pairedTask),
                  },
                ]
              : []),
            ...(plansSection !== null ? [plansSection] : []),
            {
              id: 'usage',
              label: 'Usage',
              presentation: 'submenu' as const,
              icon: <DataUsageIcon />,
              entries: usageEntries.map(toViewEntry),
            },
            {
              id: 'automations',
              label: 'Workflows',
              presentation: 'submenu' as const,
              icon: <WorkflowsIcon size="xl" />,
              entries: automationsEntries.map(toViewEntry),
            },
            ...(sessionBreakdownEntries.length > 0
              ? [
                  {
                    id: 'session-breakdown',
                    label: 'Session breakdown',
                    presentation: 'submenu' as const,
                    icon: <BarChart4BarsIcon />,
                    entries: sessionBreakdownEntries.map(toViewEntry),
                  },
                ]
              : []),
            {
              id: 'activity',
              label: 'Activity',
              entries: sectionEntries.map(toViewEntry),
            },
            ...(browserProfileSection !== null ? [browserProfileSection] : []),
          ]}
          onClose={onClose}
        />
      ) : null}
    </>
  );
}
