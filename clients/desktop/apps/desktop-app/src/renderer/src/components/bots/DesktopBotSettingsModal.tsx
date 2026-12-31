import type { OrchestratorSettingsTab } from '@canopy/ui-app/orchestrator/OrchestratorSettingsModal';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  BotsWriteRefusedError,
  type BotsWriteFailureReason,
} from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  botPinsWithUnreadOwner,
  useBotSettingsDialog,
  useSharedBotsSnapshot,
  type BotSettingsDialogControls,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotPluginsSaveFailure,
  BotSettingsDialog,
  BotResumeAfterUsageLimitsSetting,
  NEW_BOT_COPY,
  BotWorkAtOnceSetting,
  type BotDeleteStopSharing,
  type BotWorkAtOnceValue,
} from '@canopy/ui-app/bots';
import { DesktopBotModeSetting } from './DesktopBotModeControl';
import { DesktopBotPausedNotice } from './DesktopBotPausedNotice';
import { BotSavedRulesSection } from '@canopy/ui-app/bots';
import {
  botSavedRulesFor,
  useDesktopBotSavedRules,
} from '@/lib/bots/bot-saved-rules';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { BotSettingsFocusRequest } from '@/components/app-advisor/AppAdvisorWindowSettings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  BOT_PLUGINS_DESCRIPTION,
  BOT_PLUGINS_LABEL,
  BOT_PLUGINS_SELECTION_COPY,
} from '@canopy/ui-shared/lib';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
import { useProjectsStore } from '@/stores/projectsStore';
import { useDesktopBotsScope } from '@/components/bots/useDesktopBotsScope';
import { DesktopBotScopeField } from '@/components/bots/DesktopBotScopeField';
import {
  readShareRecord,
  useBotShareRead,
} from '@/components/bots/useBotShareRead';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';
import {
  generateDesktopBotAvatar,
  saveDesktopBotCheckInSetting,
  saveDesktopBotPluginSelections,
  saveDesktopBotResumeAfterUsageLimits,
  saveDesktopBotWorkAtOnce,
} from '@/lib/bots/desktop-bots-client';
import { DesktopBotStartTab } from './DesktopBotStartTab';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import {
  BotCheckInSettings,
  type BotCheckInSettingsValue,
} from '@canopy/ui-app/bots/work';

export interface DesktopBotSettingsModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  readonly onDeleted?: (bot: BotRecord) => void;
  readonly focus?: BotSettingsFocusRequest;
  readonly initialTab?: OrchestratorSettingsTab;
}

const NO_PLUGINS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

function BotPluginsPicker({ botId }: { readonly botId: string }): JSX.Element {
  const [selections, setSelections] = useState<ChatTabPluginSelections | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setSelections(settings.pluginSelections);
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [botId]);
  return (
    <>
      <SettingsPluginPicker
        layout="field"
        label={BOT_PLUGINS_LABEL}
        selectionCopy={BOT_PLUGINS_SELECTION_COPY}
        description={BOT_PLUGINS_DESCRIPTION}
        selections={selections ?? NO_PLUGINS}
        disabled={selections === null || saving}
        onChange={(next): void => {
          setSaving(true);
          setFailure(null);
          void saveDesktopBotPluginSelections(botId, next)
            .then((saved) => setSelections(saved))
            .catch((error: unknown) => {
              reportClientAppError(error);
              setFailure(
                error instanceof BotsWriteRefusedError
                  ? error.reason
                  : 'storage_failed',
              );
            })
            .finally(() => setSaving(false));
        }}
      />
      <BotPluginsSaveFailure reason={failure} />
    </>
  );
}

function BotWorkAtOncePicker({
  botId,
  focusRequest,
}: {
  readonly botId: string;
  readonly focusRequest: number | undefined;
}): JSX.Element {
  const [value, setValue] = useState<BotWorkAtOnceValue | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setValue(settings.workAtOnce);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, loadAttempt]);
  return (
    <BotWorkAtOnceSetting
      {...(focusRequest === undefined ? {} : { focusRequest })}
      value={value}
      saving={saving}
      failure={failure}
      loadFailed={loadFailed}
      onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
      onChange={(next): void => {
        setSaving(true);
        setFailure(null);
        void saveDesktopBotWorkAtOnce(botId, next)
          .then((saved) => setValue(saved))
          .catch((error: unknown) => {
            reportClientAppError(error);
            setFailure(
              error instanceof BotsWriteRefusedError
                ? error.reason
                : 'storage_failed',
            );
            setValue(null);
            setLoadAttempt((attempt) => attempt + 1);
          })
          .finally(() => setSaving(false));
      }}
    />
  );
}

function BotCheckInSettingsPicker({
  botId,
}: {
  readonly botId: string;
}): JSX.Element {
  const [value, setValue] = useState<BotCheckInSettingsValue | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled)
          setValue({
            checkIns: settings.checkIns.enabled,
            activeHours: settings.activeHours,
            suggestionsPerDay: settings.suggestionsPerDay,
          });
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, loadAttempt]);
  const save = (
    request: Parameters<typeof saveDesktopBotCheckInSetting>[0],
    next: BotCheckInSettingsValue,
  ): void => {
    setSaving(true);
    setFailure(null);
    void saveDesktopBotCheckInSetting(request)
      .then(() => setValue(next))
      .catch((error: unknown) => {
        reportClientAppError(error);
        setFailure(
          error instanceof BotsWriteRefusedError
            ? error.reason
            : 'storage_failed',
        );
        setValue(null);
        setLoadAttempt((attempt) => attempt + 1);
      })
      .finally(() => setSaving(false));
  };
  return (
    <BotCheckInSettings
      value={value}
      saving={saving}
      failure={failure}
      loadFailed={loadFailed}
      onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
      onCheckInsChange={(enabled): void => {
        if (value !== null)
          save(
            { botId, kind: 'checkIns', enabled, surface: 'settings' },
            { ...value, checkIns: enabled },
          );
      }}
      onActiveHoursChange={(activeHours): void => {
        if (value !== null)
          save(
            { botId, kind: 'activeHours', activeHours },
            { ...value, activeHours },
          );
      }}
      onSuggestionsChange={(suggestionsPerDay): void => {
        if (value !== null)
          save(
            { botId, kind: 'suggestionsPerDay', suggestionsPerDay },
            { ...value, suggestionsPerDay },
          );
      }}
    />
  );
}

function BotResumeAfterUsageLimitsPicker({
  botId,
}: {
  readonly botId: string;
}): JSX.Element {
  const [value, setValue] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    void window.api.bots
      .loadSettings({ botId })
      .then((settings) => {
        if (!cancelled) setValue(settings.resumeAfterUsageLimits);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoadFailed(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [botId, loadAttempt]);
  return (
    <BotResumeAfterUsageLimitsSetting
      value={value}
      saving={saving}
      failure={failure}
      loadFailed={loadFailed}
      onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
      onChange={(next): void => {
        setSaving(true);
        setFailure(null);
        void saveDesktopBotResumeAfterUsageLimits(botId, next)
          .then((saved) => setValue(saved))
          .catch((error: unknown) => {
            reportClientAppError(error);
            setFailure(
              error instanceof BotsWriteRefusedError
                ? error.reason
                : 'storage_failed',
            );
            setValue(null);
            setLoadAttempt((attempt) => attempt + 1);
          })
          .finally(() => setSaving(false));
      }}
    />
  );
}

function useDeleteSharing(dialog: BotSettingsDialogControls): {
  dialog: BotSettingsDialogControls;
  stopSharing: BotDeleteStopSharing;
} {
  const confirmingBotId =
    dialog.deletePhase === 'confirming' ? (dialog.bot?.botId ?? null) : null;
  const { reading, offer } = useBotShareRead(confirmingBotId);
  const { cancelDelete, requestDelete, confirmDelete: deleteNow } = dialog;
  const failure = dialog.deleteFailure;
  const [preparing, setPreparing] = useState(false);
  const inFlight = useRef(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  const named = useRef<string | null>(null);
  const forgetOffered =
    forgetError === null && failure?.reason === 'share_unconfirmed';
  const confirming = useRef<string | null>(null);
  useEffect(() => {
    confirming.current = confirmingBotId;
    return (): void => {
      confirming.current = null;
    };
  }, [confirmingBotId]);
  const confirmDelete = useCallback((): void => {
    if (confirmingBotId === null || reading || inFlight.current) return;
    inFlight.current = true;
    setPreparing(true);
    setForgetError(null);
    const prepare = async (): Promise<string | null> => {
      if (!forgetOffered) {
        named.current = await readShareRecord(confirmingBotId).catch(
          (error: unknown) => {
            reportClientAppError(error);
            return null;
          },
        );
        return null;
      }
      const reply = await window.api.bots.shareStop({
        botId: confirmingBotId,
        expectedSharedBotId: named.current,
        forget: true,
        forDelete: true,
      });
      return reply.ok ? null : resolveSharedResourceErrorMessage(reply.message);
    };
    void prepare()
      .catch((error: unknown) => {
        reportClientAppError(error);
        return resolveSharedResourceErrorMessage(error);
      })
      .then((error) => {
        inFlight.current = false;
        setPreparing(false);
        if (confirming.current !== confirmingBotId) return;
        if (error === null) deleteNow();
        else setForgetError(error);
      });
  }, [confirmingBotId, deleteNow, forgetOffered, reading]);
  const wrapped = useMemo(
    (): BotSettingsDialogControls => ({
      ...dialog,
      deleteFailure: preparing ? null : dialog.deleteFailure,
      confirmDelete,
      requestDelete: (): void => {
        setForgetError(null);
        requestDelete();
      },
      cancelDelete: (): void => {
        if (preparing) return;
        setForgetError(null);
        cancelDelete();
      },
    }),
    [cancelDelete, confirmDelete, dialog, preparing, requestDelete],
  );
  const refusedForShare =
    failure?.reason === 'share_unconfirmed' ||
    failure?.reason === 'sharing_not_stopped';
  return {
    dialog: wrapped,
    stopSharing: {
      reading,
      offer,
      stopping: preparing,
      error:
        forgetError ??
        (!preparing && refusedForShare && failure.message !== null
          ? resolveSharedResourceErrorMessage(failure.message)
          : null),
      forgetOffered,
    },
  };
}

export function DesktopBotSettingsModal({
  botId,
  onClose,
  onDeleted,
  focus,
  initialTab,
}: DesktopBotSettingsModalProps): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const raw = useSharedBotsSnapshot();
  const botsScope = useDesktopBotsScope(raw);
  const { snapshot } = botsScope;
  const rawBot =
    raw.status === 'ready'
      ? raw.bots.find((candidate) => candidate.botId === botId)
      : undefined;
  const view = rawBot === undefined ? null : botsScope.viewOf(rawBot);
  const { dialog, stopSharing } = useDeleteSharing(
    useBotSettingsDialog(bots, snapshot, botId, { onDeleted }),
  );
  const settingsClient = useMemo(
    () => bots?.botSettings?.(botId),
    [bots, botId],
  );
  const { offered: projects, all: allProjects } = useBotPinProjects(
    view?.scope ?? null,
  );
  const outOfScopeNote = useMemo((): string | undefined => {
    if (
      projects.length === 0 ||
      view === null ||
      view.scope === null ||
      view.droppedPins.length === 0
    )
      return undefined;
    const names = view.droppedPins.flatMap((pin) => {
      const name = allProjects.find(
        (project) => project.id === pin.projectId,
      )?.name;
      return name === undefined ? [] : [name];
    });
    return names.length === 0
      ? undefined
      : NEW_BOT_COPY.pinsOutOfScope(
          botsScope.scopeLabel(view.scope),
          names.join(', '),
        );
  }, [allProjects, botsScope, projects, view]);
  const loadWarnings = useProjectsStore((state) => state.projectLoadWarnings);
  const ownerUnreadNote = useMemo((): string | undefined => {
    if (rawBot === undefined || view === null) return undefined;
    const unread = new Map(
      loadWarnings.flatMap((warning) =>
        warning.code === 'workspace-load-failed' && warning.settingsUnreadable
          ? [[warning.workspaceId, warning.workspaceName] as const]
          : [],
      ),
    );
    const names = botPinsWithUnreadOwner(
      rawBot,
      view,
      new Set(unread.keys()),
    ).flatMap((pin) => unread.get(pin.projectId) ?? []);
    return names.length === 0 ? undefined : NEW_BOT_COPY.pinsOwnerUnread(names);
  }, [loadWarnings, rawBot, view]);
  const pinsNote =
    [outOfScopeNote, ownerUnreadNote]
      .filter((note) => note !== undefined)
      .join(' ') || undefined;
  const close = useCallback((): void => onClose(), [onClose]);
  const botWorkEnabled = useDesktopBotWorkEnabled();
  const bot = dialog.bot;
  const savedRules = useDesktopBotSavedRules();
  return (
    <BotSettingsDialog
      dialog={dialog}
      {...(focus?.control === 'workAtOnce'
        ? { initialTab: 'advanced' as const }
        : initialTab === undefined
          ? {}
          : { initialTab })}
      {...(settingsClient === undefined ? {} : { settingsClient })}
      projects={projects}
      {...(dialog.editable
        ? {
            notice: <DesktopBotPausedNotice botId={botId} />,
            mode: (
              <DesktopBotModeSetting
                botId={botId}
                layout="field"
                onClose={close}
              />
            ),
          }
        : {})}
      {...(pinsNote === undefined ? {} : { pinsNote })}
      plugins={
        dialog.editable ? (
          <>
            {rawBot === undefined ? null : (
              <DesktopBotScopeField
                bot={rawBot}
                scope={botsScope}
                bots={bots}
              />
            )}
            <BotWorkAtOncePicker
              botId={botId}
              focusRequest={
                focus?.control === 'workAtOnce' ? focus.request : undefined
              }
            />
            <BotResumeAfterUsageLimitsPicker botId={botId} />
            {botWorkEnabled ? <BotCheckInSettingsPicker botId={botId} /> : null}
            <BotPluginsPicker botId={botId} />
          </>
        ) : null
      }
      {...(dialog.editable && bot !== null && savedRules.enabled
        ? {
            savedRules: (
              <BotSavedRulesSection
                botName={bot.name}
                rules={
                  savedRules.listed === null
                    ? savedRules.unavailable
                      ? null
                      : []
                    : botSavedRulesFor(savedRules.listed, botId)
                }
                removing={savedRules.removing}
                problem={savedRules.problem}
                onRemove={savedRules.remove}
              />
            ),
          }
        : {})}
      {...(dialog.editable && bot !== null
        ? {
            triggers: (slack: ReactNode | null): JSX.Element => (
              <DesktopBotStartTab
                key={botId}
                bot={bot}
                bots={bots}
                pinScope={view?.scope ?? null}
                slack={slack}
                onClose={close}
              />
            ),
          }
        : {})}
      deleteStopSharing={stopSharing}
      generateAvatar={generateDesktopBotAvatar}
      onClose={close}
    />
  );
}
