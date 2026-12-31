import { memo, useEffect, useRef, useState, type JSX } from 'react';
import type { BotApprovalChat } from '@canopy/desktop-shared/lib/bot-approvals';
import { botModeNudgeFor } from '@canopy/protocol/bots/bot-mode-nudge';
import {
  BotModeDialog,
  BotModeNudgeCard,
  BotModeChangedLine,
} from '@canopy/ui-app/bots';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useCustomBotForProject } from '@/components/bots/useBotWorkspace';
import { useBotApprovalRowsEnabled } from '@/components/chat/bot-approval-rows';
import {
  markBotModeNudgeSwitched,
  useBotApprovalChatRows,
} from '@/lib/bots/bot-approval-rows';
import { useBotModeIntroPending } from '@/lib/bots/bot-mode-intro-pending';
import {
  readBotModeNudgeNotNow,
  recordBotModeNudgeNotNow,
  useBotModeNudgeNotNowVersion,
} from '@/lib/bots/bot-mode-nudge-not-now';
import {
  noteBotModeSaved,
  useDesktopBotMode,
} from '@/lib/bots/desktop-bot-mode';
import { saveDesktopBotMode } from '@/lib/bots/desktop-bots-client';

/**
 * Bot modes S10 (CAN-10160): the approval-streak card at the end of a custom
 * Bot's chat, under its "Waiting for you" rows. The outcomes come with the
 * rows' list (the strip beside it keeps that list read); `botModeNudgeFor`
 * decides the card from them, the badge's own mode read and the Not now
 * marks. Nothing shows where the rows don't (Labs Bots and Bot modes on,
 * this computer's own window). CAN-10204: once it switched the Bot, main
 * has recorded "Mode changed to Autopilot by you." in the Bot's Primary chat,
 * so the card leaves nothing there and a line of its own in any other chat.
 */
export const DesktopBotModeNudge = memo(function DesktopBotModeNudge({
  chat,
  isPrimary,
}: {
  readonly chat: BotApprovalChat;
  /** Whether this chat is the Bot's Primary, where the row is recorded. */
  readonly isPrimary: boolean;
}): JSX.Element | null {
  const enabled =
    useBotApprovalRowsEnabled() &&
    window.api.remoteControl.getContext().mode === 'local';
  const bot = useCustomBotForProject(chat.projectId);
  if (!enabled || bot === null) return null;
  return (
    <DesktopBotModeNudgeBody
      // A card's state stays with its chat and Bot.
      key={`${chat.chatId}\n${bot.botId}`}
      chatId={chat.chatId}
      botId={bot.botId}
      botName={bot.name}
      isPrimary={isPrimary}
    />
  );
});

function DesktopBotModeNudgeBody({
  chatId,
  botId,
  botName,
  isPrimary,
}: {
  readonly chatId: string;
  readonly botId: string;
  readonly botName: string;
  readonly isPrimary: boolean;
}): JSX.Element | null {
  const mode = useDesktopBotMode(botId, true);
  const rows = useBotApprovalChatRows(chatId);
  // Read on every render: a Not now here re-renders through the version,
  // and another window's applies at the next list.
  useBotModeNudgeNotNowVersion();
  const marks = readBotModeNudgeNotNow();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const introPending = useBotModeIntroPending(botId);
  const nudge =
    mode.loadFailed || introPending
      ? null
      : botModeNudgeFor({
          outcomes: rows.nudge,
          botId,
          view: mode.view,
          marks,
        });
  // A card that hides, or comes back for another class, starts afresh.
  const shownClass = nudge?.actionClass ?? null;
  useEffect(() => {
    setConfirming(false);
    setSaveFailed(false);
  }, [shownClass]);

  const confirm = (): void => {
    setSaving(true);
    setSaveFailed(false);
    saveDesktopBotMode(botId, 'autopilot')
      .then((saved) => {
        // R8: only a save that returned Autopilot says "by you".
        if (saved === 'autopilot') markBotModeNudgeSwitched(chatId);
        else if (mounted.current) setSaveFailed(true);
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

  const dialog = dialogOpen ? (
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
  ) : null;

  if (rows.nudgeSwitched)
    return isPrimary ? (
      dialog
    ) : (
      <>
        <div className="py-2">
          <BotModeChangedLine mode="autopilot" announce />
        </div>
        {dialog}
      </>
    );
  if (nudge === null) return dialog;
  return (
    <>
      <div className="py-2">
        <BotModeNudgeCard
          botName={botName}
          action={nudge.actionClass}
          count={nudge.count}
          confirming={confirming}
          saving={saving}
          saveFailed={saveFailed}
          onSwitch={(): void => setConfirming(true)}
          onCancel={(): void => {
            setConfirming(false);
            setSaveFailed(false);
          }}
          onConfirm={confirm}
          onNotNow={(): void => {
            recordBotModeNudgeNotNow(nudge.notNow);
            setConfirming(false);
            setSaveFailed(false);
          }}
          onSettings={(): void => {
            // Opening reads again: another window may have changed it.
            mode.retry();
            setDialogOpen(true);
          }}
        />
      </div>
      {dialog}
    </>
  );
}
