import { memo, useEffect, useRef, useState, type JSX } from 'react';
import { shouldOfferAutopilotIntro } from '@canopy/protocol/bots/bot-mode-intro';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotModeDialog,
  BotModeIntroCard,
  type BotModeView,
} from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCustomBotForProject } from '@/components/bots/useBotWorkspace';
import {
  noteBotModeSaved,
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import {
  botModeIntroOwedChat,
  holdBotModeIntroOnScreen,
  setBotModeIntroOwed,
  useBotModeIntroOwedChat,
} from '@/lib/bots/bot-mode-intro-pending';
import {
  recordDesktopBotModeIntroSeen,
  saveDesktopBotMode,
} from '@/lib/bots/desktop-bots-client';

export const DesktopBotModeIntroInline = memo(
  function DesktopBotModeIntroInline({
    projectId,
    chatId,
    live,
  }: {
    readonly projectId: string;
    readonly chatId: string;
    readonly live: boolean;
  }): JSX.Element | null {
    const local = window.api.remoteControl.getContext().mode === 'local';
    const bot = useCustomBotForProject(projectId);
    if (!live || !local || bot === null) return null;
    return (
      <DesktopBotModeIntroHost
        key={`${chatId}\n${bot.botId}`}
        botId={bot.botId}
        botName={bot.name}
        chatId={chatId}
      />
    );
  },
);

export function DesktopBotModeIntroHost({
  botId,
  botName,
  chatId,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly chatId: string;
}): JSX.Element | null {
  const enabled = useDesktopBotModesEnabled();
  if (!enabled || botId === APP_ADVISOR_BOT_ID) return null;
  return (
    <DesktopBotModeIntroBody botId={botId} botName={botName} chatId={chatId} />
  );
}

interface IntroSettings {
  readonly instructions: string;
  readonly seenAt: string | null;
}

type Phase = 'deciding' | 'shown' | 'hidden';

function offered(
  botId: string,
  settings: IntroSettings,
  view: BotModeView,
  seenAt: string | null,
): boolean {
  return shouldOfferAutopilotIntro({
    enabled: true,
    customBot: botId !== APP_ADVISOR_BOT_ID,
    seenAt,
    override: view.override,
    effective: view.effective,
    org:
      view.org === null ? null : { known: view.org.known, maxMode: view.max },
    instructions: settings.instructions,
  });
}

function DesktopBotModeIntroBody({
  botId,
  botName,
  chatId,
}: {
  readonly botId: string;
  readonly botName: string;
  readonly chatId: string;
}): JSX.Element | null {
  const mode = useDesktopBotMode(botId, true);
  const [settings, setSettings] = useState<IntroSettings | null>(null);
  const [phase, setPhase] = useState<Phase>('deciding');
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const mounted = useRef(true);
  const recordStarted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const bots = window.api?.bots;
    if (!bots) {
      setPhase('hidden');
      return;
    }
    bots
      .loadSettings({ botId })
      .then((view) => {
        if (!mounted.current) return;
        if (!('instructions' in view)) {
          setPhase('hidden');
          return;
        }
        setSettings({
          instructions: view.instructions.content,
          seenAt: view.botModeIntroSeenAt,
        });
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (mounted.current) setPhase('hidden');
      });
  }, [botId]);

  const view = mode.view;
  const loadFailed = mode.readsFailed;
  useEffect(() => {
    if (phase !== 'deciding') return;
    if (loadFailed) {
      setPhase('hidden');
      return;
    }
    if (settings === null || view === null) return;
    if (!mode.limitKnown) return;
    const owedChat = botModeIntroOwedChat(botId);
    if (owedChat !== null && owedChat !== chatId) {
      setPhase('hidden');
      return;
    }
    const pending = owedChat === chatId;
    if (!offered(botId, settings, view, pending ? null : settings.seenAt)) {
      setPhase('hidden');
      return;
    }
    if (pending) {
      setPhase('shown');
      return;
    }
    if (recordStarted.current) return;
    recordStarted.current = true;
    recordDesktopBotModeIntroSeen(botId)
      .then((recorded) => {
        if (recorded) setBotModeIntroOwed(botId, chatId);
        if (mounted.current) setPhase(recorded ? 'shown' : 'hidden');
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (mounted.current) setPhase('hidden');
      });
  }, [phase, loadFailed, settings, view, mode.limitKnown, botId, chatId]);

  const withdrawn =
    settings !== null && view !== null && !offered(botId, settings, view, null);
  const ended =
    withdrawn && mode.limitKnown && (view.org === null || view.org.known);
  useEffect(() => {
    if (!ended) return;
    setBotModeIntroOwed(botId, null);
    if (phase === 'shown') setPhase('hidden');
  }, [ended, phase, botId]);

  const owed = useBotModeIntroOwedChat(botId) === chatId;
  const visible =
    phase === 'shown' &&
    owed &&
    settings !== null &&
    view !== null &&
    !withdrawn;
  const holdsScreen =
    visible ||
    (phase === 'deciding' && owed && (view === null || mode.limitKnown));
  useEffect(() => {
    if (!holdsScreen) return undefined;
    return holdBotModeIntroOnScreen(botId);
  }, [holdsScreen, botId]);

  const dismiss = (): void => {
    setBotModeIntroOwed(botId, null);
    setPhase('hidden');
  };

  const confirm = (): void => {
    setSaving(true);
    setSaveFailed(false);
    saveDesktopBotMode(botId, 'autopilot')
      .then((saved) => {
        if (saved === 'autopilot') setBotModeIntroOwed(botId, null);
        if (!mounted.current) return;
        if (saved === 'autopilot') setPhase('hidden');
        else setSaveFailed(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (mounted.current) setSaveFailed(true);
      })
      .finally(() => {
        if (mounted.current) setSaving(false);
        noteBotModeSaved();
      });
  };

  return (
    <>
      {visible ? (
        <div className="py-2">
          <BotModeIntroCard
            confirming={confirming}
            saving={saving}
            saveFailed={saveFailed}
            onSwitch={(): void => setConfirming(true)}
            onCancel={(): void => {
              setConfirming(false);
              setSaveFailed(false);
            }}
            onConfirm={confirm}
            onNotNow={dismiss}
            onDismiss={dismiss}
            onSettings={(): void => {
              dismiss();
              mode.retry();
              setDialogOpen(true);
            }}
          />
        </div>
      ) : null}
      {dialogOpen ? (
        <BotModeDialog
          botName={botName}
          view={mode.view}
          loadFailed={mode.loadFailed}
          saving={mode.saving}
          saveFailed={mode.saveFailed}
          onRetry={mode.retry}
          onChange={mode.save}
          onClose={(): void => setDialogOpen(false)}
        />
      ) : null}
    </>
  );
}
