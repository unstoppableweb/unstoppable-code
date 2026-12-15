import { useEffect, useRef, useState, type JSX } from 'react';
import { shouldOfferAutopilotIntro } from '@canopy/protocol/bots/bot-mode-intro';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotModeDialog,
  BotModeIntroCard,
  type BotModeView,
} from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  noteBotModeSaved,
  useDesktopBotMode,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';
import {
  recordDesktopBotModeIntroSeen,
  saveDesktopBotMode,
} from '@/lib/bots/desktop-bots-client';

/**
 * Bot modes release (CAN-10161): the one-time "switch to Autopilot?" card in
 * a custom Bot's chat. When `shouldOfferAutopilotIntro` holds, the card is
 * first recorded as shown in the Bot's settings and appears only if this
 * window recorded it, so it shows once per Bot. A failed read or write shows
 * nothing. Keyed by the Bot by its caller.
 */

/**
 * Cards this window showed that the person hasn't acted on yet. A remount
 * (the container viewer, a layout change, another Bot and back) shows them
 * again until Switch, Not now or Settings; a new launch doesn't.
 */
const pendingIntroCards = new Set<string>();
export function DesktopBotModeIntroHost({
  botId,
  botName,
}: {
  readonly botId: string;
  readonly botName: string;
}): JSX.Element | null {
  const enabled = useDesktopBotModesEnabled();
  if (!enabled || botId === APP_ADVISOR_BOT_ID) return null;
  return <DesktopBotModeIntroBody botId={botId} botName={botName} />;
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
  settings: IntroSettings,
  view: BotModeView,
  seenAt: string | null,
): boolean {
  return shouldOfferAutopilotIntro({
    enabled: true,
    customBot: view.overrideSupported,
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
}: {
  readonly botId: string;
  readonly botName: string;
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
    const pending = pendingIntroCards.has(botId);
    if (!offered(settings, view, pending ? null : settings.seenAt)) {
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
        if (recorded) pendingIntroCards.add(botId);
        if (mounted.current) setPhase(recorded ? 'shown' : 'hidden');
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (mounted.current) setPhase('hidden');
      });
  }, [phase, loadFailed, settings, view, botId]);

  const dismiss = (): void => {
    pendingIntroCards.delete(botId);
    setPhase('hidden');
  };

  const confirm = (): void => {
    setSaving(true);
    setSaveFailed(false);
    saveDesktopBotMode(botId, 'autopilot')
      .then((saved) => {
        if (saved === 'autopilot') pendingIntroCards.delete(botId);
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
      {phase === 'shown' &&
      settings !== null &&
      view !== null &&
      offered(settings, view, null) ? (
        <div className="px-3 pt-2">
          <BotModeIntroCard
            confirming={confirming}
            saving={saving}
            saveFailed={saveFailed}
            onSwitch={(): void => setConfirming(true)}
            onConfirm={confirm}
            onNotNow={dismiss}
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
