'use client';

import { useState, type JSX, type ReactNode } from 'react';
import type { BotMode, EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  Badge,
  Button,
  DialogModal,
  ErrorState,
  Heading,
  Notice,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BOT_MODE_ICON,
  botModeLabel,
  botModeLimitCopy,
  botModeSourceCopy,
  type BotModeOrgScope,
} from './bot-mode-copy';
import {
  BotModeChoices,
  BotModeChoicesSkeleton,
  BotModeGlyph,
} from './BotModeChoices';

/** What a window knows about one Bot's mode, as the dialog shows it. */
export interface BotModeView {
  readonly effective: EffectiveBotMode;
  /** The Bot's own mode; `null` uses the default. */
  readonly override: BotMode | null;
  /** The organization's limit in an organization; `null` in Personal. */
  readonly max: BotMode | null;
  /** The organization the Bot works in; `null` in Personal. */
  readonly org: BotModeOrgScope | null;
}

/**
 * The Bot's mode beside its name in the chat header: the mode's icon and
 * label. Every mode, Autopilot too, is a neutral badge (CAN-10414: Autopilot
 * reads as friendly, not as a warning; a badge never takes the accent, see
 * docs/design/markers.md). It opens the Bot mode dialog.
 */
export function BotModeHeaderButton({
  mode,
  onOpen,
}: {
  readonly mode: BotMode;
  readonly onOpen: () => void;
}): JSX.Element {
  return (
    <span className="electron-no-drag inline-flex shrink-0 items-center">
      <Button
        variant="ghost"
        size="xs"
        onClick={onOpen}
        // No Bot name here: it is user text, and session replay keeps
        // attributes the text mask doesn't cover.
        aria-label={`Bot mode: ${botModeLabel(mode)}. Change`}
        data-testid="bot-mode-badge"
      >
        <Badge icon={BOT_MODE_ICON[mode]}>{botModeLabel(mode)}</Badge>
      </Button>
    </span>
  );
}

export interface BotModeDialogProps {
  readonly botName: string;
  /** `null` while it is read, or when it couldn't be read. */
  readonly view: BotModeView | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (mode: BotMode | null) => void;
  readonly onClose: () => void;
  /**
   * Why the dialog opened, when something else opened it (CAN-10162 R5: a
   * workflow its mode stopped). Shown above the choices; it decides nothing.
   */
  readonly context?: ReactNode;
}

/**
 * The Bot mode dialog: a modal over the chat, which keeps the chat and its
 * scroll underneath. A Bot that follows the default shows the mode it has
 * now, checked, and Done writes nothing (CAN-10414); a mode chosen here is
 * this Bot's own. "Now" says where the mode comes from.
 */
export function BotModeDialog({
  botName,
  view,
  loadFailed,
  saving,
  saveFailed,
  onRetry,
  onChange,
  onClose,
  context,
}: BotModeDialogProps): JSX.Element {
  // While the Autopilot confirmation waits, its button is the primary.
  const [autopilotPending, setAutopilotPending] = useState(false);
  return (
    <DialogModal
      title="Bot mode"
      onClose={onClose}
      maxWidth="lg"
      dataTestId="bot-mode-dialog"
      footer={
        <div className="flex justify-end">
          <Button
            variant={autopilotPending ? 'secondary' : 'primary'}
            size="compact"
            onClick={onClose}
            data-testid="bot-mode-dialog-done"
          >
            Done
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3" data-testid="bot-mode-section">
        <Heading level={3} variant="label">
          How much should <span className={REPLAY_MASK_CLASS}>{botName}</span>{' '}
          do on its own?
        </Heading>
        {context}
        {view === null ? (
          loadFailed ? (
            <ErrorState
              space="panel"
              message="Couldn’t load this Bot’s mode."
              onRetry={onRetry}
              testId="bot-mode-load-error"
              retryTestId="bot-mode-retry"
            />
          ) : (
            <BotModeChoicesSkeleton
              label="Loading this Bot’s mode"
              testId="bot-mode-skeleton"
            />
          )
        ) : (
          <BotModeDialogBody
            view={view}
            saving={saving}
            onChange={onChange}
            onAutopilotPendingChange={setAutopilotPending}
          />
        )}
        {saveFailed ? (
          <Notice
            intent="attention"
            announcement="assertive"
            data-testid="bot-mode-save-failed"
          >
            Couldn’t save this Bot’s mode. It shows what is saved now.
          </Notice>
        ) : null}
      </div>
    </DialogModal>
  );
}

/**
 * CAN-10414: the one rule for writing a Bot's mode from its dialog. While
 * the Bot follows the default, choosing the mode it has now writes nothing,
 * so it keeps following the default; only another mode becomes its own.
 * Choosing what is already saved writes nothing either.
 */
function botModeChoiceWrites(view: BotModeView, mode: BotMode | null): boolean {
  if (mode === view.override) return false;
  return view.override !== null || mode !== view.effective.mode;
}

function BotModeDialogBody({
  view,
  saving,
  onChange,
  onAutopilotPendingChange,
}: {
  readonly view: BotModeView;
  readonly saving: boolean;
  readonly onChange: (mode: BotMode | null) => void;
  readonly onAutopilotPendingChange: (pending: boolean) => void;
}): JSX.Element {
  return (
    <>
      <BotModeChoices
        label="Mode"
        // CAN-10414: no "Use … default" row. A Bot that follows the default
        // shows the mode it has now; Done without a change keeps it
        // following the default, as only a choice writes. CAN-10427: every
        // Bot, the Orchestrator included, has its own mode.
        value={view.override ?? view.effective.mode}
        max={view.max}
        limitCopy={view.org === null ? '' : botModeLimitCopy(view.org)}
        disabled={saving}
        onChange={(mode): void => {
          if (botModeChoiceWrites(view, mode)) onChange(mode);
        }}
        testIdPrefix="bot-mode"
        autopilotConfirm="button"
        onAutopilotPendingChange={onAutopilotPendingChange}
      />
      <span
        className="flex items-center gap-1.5 text-xs fg-tertiary"
        data-testid="bot-mode-effective"
      >
        Now
        <BotModeGlyph mode={view.effective.mode} size="sm" />
        <span className="fg-secondary">
          {botModeLabel(view.effective.mode)}
        </span>
        <span>· {botModeSourceCopy(view.effective, view.org)}</span>
      </span>
    </>
  );
}
