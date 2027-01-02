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

export const DesktopBotModeNudge = memo(function DesktopBotModeNudge({
  chat,
  isPrimary,
}: {
  readonly chat: BotApprovalChat;
  readonly isPrimary: boolean;
}): JSX.Element | null {
  const enabled =
    useBotApprovalRowsEnabled() &&
    window.api.remoteControl.getContext().mode === 'local';
  const bot = useCustomBotForProject(chat.projectId);
  if (!enabled || bot === null) return null;
  return (
    <DesktopBotModeNudgeBody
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
        if (saved === 'autopilot') markBotModeNudgeSwitched(chatId);
        else if (mounted.current) setSaveFailed(true);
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
            mode.retry();
            setDialogOpen(true);
          }}
        />
      </div>
      {dialog}
    </>
  );
}
