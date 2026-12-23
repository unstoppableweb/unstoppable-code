/**
 * Host adapter for a custom Bot's settings (CAN-7405, BOTS-26): the shared
 * `BotSettingsDialog` over this window's Bot registry snapshot, main's
 * person-only Bot settings route and the desktop plugin picker. Plugins save
 * as soon as they change, as the Orchestrator's do; the rest saves with Save.
 */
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
import { DesktopBotPausedNotice } from './DesktopBotPausedNotice';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { BotSettingsFocusRequest } from '@/components/app-advisor/AppAdvisorWindowSettings';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  type PluginPickerSelectionCopy,
} from '@canopy/ui-shared/lib';
import { SettingsPluginPicker } from '@/components/settings/SettingsPluginPicker';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';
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
import { useDesktopBotWorkEnabled } from './DesktopBotWork';
import {
  BotCheckInSettings,
  type BotCheckInSettingsValue,
} from '@canopy/ui-app/bots/work';

export interface DesktopBotSettingsModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  /** After the Bot was deleted. */
  readonly onDeleted?: (bot: BotRecord) => void;
  /**
   * The control to scroll to and focus once it shows, again for each new
   * request (CAN-10290).
   */
  readonly focus?: BotSettingsFocusRequest;
  /** The tab the settings open on; the first tab when absent. */
  readonly initialTab?: OrchestratorSettingsTab;
}

const BOT_PLUGINS_LABEL = 'Plugins';

/** The Orchestrator's picker words, titled for any Bot. */
const BOT_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  ...ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  title: BOT_PLUGINS_LABEL,
};

const NO_PLUGINS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

/** The Bot's plugin selections, read from and saved to its settings. */
function BotPluginsPicker({ botId }: { readonly botId: string }): JSX.Element {
  const [selections, setSelections] = useState<ChatTabPluginSelections | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  // Why the last save failed; the picker keeps the earlier selection.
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
        label={BOT_PLUGINS_LABEL}
        selectionCopy={BOT_PLUGINS_SELECTION_COPY}
        description="Loaded when this Bot starts a new chat."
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

/**
 * CAN-10100: the Bot's Work at once, read from and saved to its settings
 * right away. The field stays disabled while a save runs and, after a failed
 * save, until the stored value is read again: an unknown outcome shows what
 * main actually holds, and no read can land over a later save.
 */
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

/**
 * A custom Bot's Check-ins, Active hours and Suggestions, read from and
 * saved to its settings at once, as Work at once is. After a failed save it
 * reads the stored values again, so an unknown outcome shows what main holds.
 */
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

/**
 * CAN-10174: the Bot's Resume after usage limits, read from and saved to its
 * settings right away, as Work at once is. After a failed save it reads the
 * stored value again, so an unknown outcome shows what main holds.
 */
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

/**
 * CAN-9594: main stops a shared Bot's share itself before it deletes the
 * Bot, and refuses when it can't; this only says so. The confirm waits while
 * the share record is read, and a failed read says Delete also stops any
 * sharing. A refusal shows main's sentence in the share dialog's words (an
 * unreachable cloud reads as "Could not reach … Cloud", not "fetch failed").
 * After `share_unconfirmed`, Delete anyway forgets the share here first,
 * which only the person may choose: the one the record held when they
 * pressed Delete. Main forgets nothing when it holds another share by then
 * (rule N), and stops whatever share it still holds before deleting.
 */
function useDeleteSharing(dialog: BotSettingsDialogControls): {
  dialog: BotSettingsDialogControls;
  stopSharing: BotDeleteStopSharing;
} {
  const confirmingBotId =
    dialog.deletePhase === 'confirming' ? (dialog.bot?.botId ?? null) : null;
  const { reading, offer } = useBotShareRead(confirmingBotId);
  const { cancelDelete, requestDelete, confirmDelete: deleteNow } = dialog;
  const failure = dialog.deleteFailure;
  // Before main's delete starts: the record read, or Forget.
  const [preparing, setPreparing] = useState(false);
  const inFlight = useRef(false);
  const [forgetError, setForgetError] = useState<string | null>(null);
  // The share named at the last Delete; null for none, or an unreadable one.
  const named = useRef<string | null>(null);
  const forgetOffered =
    forgetError === null && failure?.reason === 'share_unconfirmed';
  // The Bot confirming now; null once this unmounts. Checked after every
  // await, so nothing is deleted for a confirm no longer on screen.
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
      // A new attempt shows no earlier refusal.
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
  // CAN-10683: the form, its diff and Triggers read the Bot's pins in its
  // scope, so a save that leaves pins alone sends none; the pins outside it
  // come from the raw record, to name the ones a pin change drops.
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
  // The Bot window and the docked Bot page never load the sidebar list.
  const { offered: projects, all: allProjects } = useBotPinProjects(
    view?.scope ?? null,
  );
  const pinsNote = useMemo((): string | undefined => {
    if (view === null || view.scope === null || view.droppedPins.length === 0)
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
  }, [allProjects, botsScope, view]);
  const close = useCallback((): void => onClose(), [onClose]);
  const botWorkEnabled = useDesktopBotWorkEnabled();
  const bot = dialog.bot;
  return (
    <BotSettingsDialog
      dialog={dialog}
      {...(initialTab === undefined ? {} : { initialTab })}
      {...(settingsClient === undefined ? {} : { settingsClient })}
      projects={projects}
      {...(dialog.editable
        ? { notice: <DesktopBotPausedNotice botId={botId} /> }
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
