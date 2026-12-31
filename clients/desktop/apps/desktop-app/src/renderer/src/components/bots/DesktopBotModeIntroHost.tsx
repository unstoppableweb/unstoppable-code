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

/**
 * Bot modes release (CAN-10161): the one-time "switch to Autopilot?" card in
 * a custom Bot's chat. When `shouldOfferAutopilotIntro` holds, the card is
 * first recorded as shown in the Bot's settings and appears only if this
 * window recorded it, so it shows once per Bot. A failed read or write shows
 * nothing. Keyed by the chat and Bot by its caller.
 *
 * CAN-10414: it is a one-off tip among one chat's messages, mounted at the
 * end of the transcript (`DesktopBotModeIntroInline`), never pinned above the
 * chat. The chat that recorded it owns it: the Bot's other chats show nothing.
 *
 * This host alone keeps the card's owed and on-screen marks
 * (`bot-mode-intro-pending`): it holds "on screen" exactly while it renders
 * the card, or is about to render an owed one again, and drops "owed" once
 * the offer is gone, whatever took it away (a badge change, an override,
 * another window).
 */

/**
 * The card's place in a chat's transcript: a custom Bot's live, writable,
 * open chat in this computer's own window. Archived, read-only and history
 * views pass `live` false, so they never record the card or show it.
 */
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
        // A card's state stays with its chat and Bot.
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
  /** The chat whose transcript shows it. */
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

/**
 * Whether the offer holds for what is read now. A shown card asks with
 * `seenAt` null: another mode, default or organization takes it away.
 */
function offered(
  botId: string,
  settings: IntroSettings,
  view: BotModeView,
  seenAt: string | null,
): boolean {
  return shouldOfferAutopilotIntro({
    enabled: true,
    // The intro's seen stamp lives in a custom Bot's settings file.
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
  const loadFailed = mode.loadFailed;
  useEffect(() => {
    if (phase !== 'deciding') return;
    if (loadFailed) {
      setPhase('hidden');
      return;
    }
    if (settings === null || view === null) return;
    const owedChat = botModeIntroOwedChat(botId);
    // Another chat of this Bot shows it: it is that chat's tip, not this one's.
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
    // Once per mount: a re-read while the record is in flight must not
    // record again, or the second reply ("already recorded") would hide it.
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
  }, [phase, loadFailed, settings, view, botId, chatId]);

  // The card hides whenever its offer fails with it counted as shown. It ends
  // for good (owed dropped) only on a definite change: another mode, an
  // override, a default or a known organization maximum. An organization
  // that couldn't be read just now (a focus re-read while offline) only
  // hides it until a read succeeds, as the card's offer says.
  const withdrawn =
    settings !== null && view !== null && !offered(botId, settings, view, null);
  const ended = withdrawn && (view.org === null || view.org.known);
  useEffect(() => {
    if (!ended) return;
    setBotModeIntroOwed(botId, null);
    if (phase === 'shown') setPhase('hidden');
  }, [ended, phase, botId]);

  // Only while it is still owed to this chat: × or Not now in another
  // host of this chat ends it here too.
  const owed = useBotModeIntroOwedChat(botId) === chatId;
  const visible =
    phase === 'shown' &&
    owed &&
    settings !== null &&
    view !== null &&
    !withdrawn;
  // On screen while the card renders, and while an owed card is read again
  // after a remount, so the streak card doesn't flash in between.
  const holdsScreen = visible || (phase === 'deciding' && owed);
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
        // What is saved decides what the badge shows, a lost reply included.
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
