import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  botPinsWithUnreadOwner,
  useBotSettingsDialog,
  useSharedBotsSnapshot,
  type BotSettingsDialogControls,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BotSettingsDialog,
  BotResumeAfterUsageLimitsSetting,
  NEW_BOT_COPY,
  BotWorkAtOnceSetting,
  type BotDeleteStopSharing,
  type LeaveBotSettings,
} from '@canopy/ui-app/bots';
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
  useDesktopBotAdvancedDraft,
  type DesktopBotAdvancedDraft,
} from '@/lib/bots/desktop-bot-advanced-settings';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { useBotWorkflowCounts } from '@/hooks/useBotWorkflowCounts';
import { DesktopBotStartTab } from './DesktopBotStartTab';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import {
  DesktopBotCheckInSettings,
  DesktopBotAdvancedLoadError,
} from './DesktopBotCheckInSettings';

export interface DesktopBotSettingsModalProps {
  readonly botId: string;
  readonly onClose: () => void;
  readonly onDeleted?: (bot: BotRecord) => void;
  readonly focus?: BotSettingsFocusRequest;
}

const NO_PLUGINS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

function AdvancedRows({
  draft,
  checkIns,
  focusRequest,
}: {
  readonly draft: DesktopBotAdvancedDraft;
  readonly checkIns: boolean;
  readonly focusRequest: number | undefined;
}): JSX.Element {
  const { values, change } = draft;
  if (draft.loadFailed)
    return (
      <>
        <DesktopBotAdvancedLoadError draft={draft} />
        {checkIns && values !== null ? (
          <DesktopBotCheckInSettings draft={draft} />
        ) : null}
      </>
    );
  return (
    <>
      <BotWorkAtOnceSetting
        {...(focusRequest === undefined ? {} : { focusRequest })}
        value={values?.workAtOnce ?? null}
        onChange={(workAtOnce): void => change({ workAtOnce })}
      />
      <SettingsPluginPicker
        layout="wide"
        label={BOT_PLUGINS_LABEL}
        selectionCopy={BOT_PLUGINS_SELECTION_COPY}
        selections={values?.pluginSelections ?? NO_PLUGINS}
        disabled={values === null}
        loading={values === null}
        onChange={(pluginSelections): void => change({ pluginSelections })}
      />
      <BotResumeAfterUsageLimitsSetting
        value={values?.resumeAfterUsageLimits ?? null}
        onChange={(resumeAfterUsageLimits): void =>
          change({ resumeAfterUsageLimits })
        }
      />
      {checkIns ? <DesktopBotCheckInSettings draft={draft} /> : null}
    </>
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
  const advanced = useDesktopBotAdvancedDraft(botId);
  const bot = dialog.bot;
  const savedRules = useDesktopBotSavedRules();
  const workflowCount = useBotWorkflowCounts()?.get(botId);
  return (
    <BotSettingsDialog
      dialog={dialog}
      {...(focus?.control === 'workAtOnce'
        ? { initialTab: 'advanced' as const }
        : {})}
      {...(settingsClient === undefined ? {} : { settingsClient })}
      projects={projects}
      {...(dialog.editable
        ? {
            notice: <DesktopBotPausedNotice botId={botId} />,
          }
        : {})}
      {...(pinsNote === undefined ? {} : { pinsNote })}
      {...(dialog.editable
        ? {
            advanced: {
              dirty: advanced.dirty,
              failure: advanced.failure,
              save: advanced.save,
              rows: (
                <>
                  {rawBot === undefined ? null : (
                    <DesktopBotScopeField
                      bot={rawBot}
                      scope={botsScope}
                      bots={bots}
                    />
                  )}
                  <AdvancedRows
                    draft={advanced}
                    checkIns={botWorkEnabled}
                    focusRequest={
                      focus?.control === 'workAtOnce'
                        ? focus.request
                        : undefined
                    }
                  />
                </>
              ),
            },
          }
        : {})}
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
            triggers: (
              slack: ReactNode | null,
              leave: LeaveBotSettings,
            ): JSX.Element => (
              <DesktopBotStartTab
                key={botId}
                bot={bot}
                bots={bots}
                pinScope={view?.scope ?? null}
                slack={slack}
                leave={leave}
              />
            ),
          }
        : {})}
      deleteStopSharing={stopSharing}
      {...(workflowCount === undefined ? {} : { workflowCount })}
      generateAvatar={generateDesktopBotAvatar}
      onClose={close}
    />
  );
}
