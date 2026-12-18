'use client';

import type { JSX } from 'react';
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
  botModeUseDefaultLabel,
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
  /** What the Bot would use without its own mode. */
  readonly fallback: EffectiveBotMode;
  /** The Bot's own mode; `null` uses the default. */
  readonly override: BotMode | null;
  /** False for a built-in Bot, which always uses the default. */
  readonly overrideSupported: boolean;
  /** The organization's limit in an organization; `null` in Personal. */
  readonly max: BotMode | null;
  /** The organization the Bot works in; `null` in Personal. */
  readonly org: BotModeOrgScope | null;
}

/**
 * The Bot's mode beside its name in the chat header: the mode's icon and
 * label, Autopilot in the danger tone. It opens the Bot mode dialog.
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
        <Badge
          icon={BOT_MODE_ICON[mode]}
          tone={mode === 'autopilot' ? 'danger' : 'neutral'}
        >
          {botModeLabel(mode)}
        </Badge>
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
}

/**
 * The Bot mode dialog: a modal over the chat, which keeps the chat and its
 * scroll underneath. "Use … default" follows the default as it changes; a
 * mode chosen here is this Bot's own. "Now" says where the mode comes from.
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
}: BotModeDialogProps): JSX.Element {
  return (
    <DialogModal
      title="Bot mode"
      onClose={onClose}
      maxWidth="lg"
      dataTestId="bot-mode-dialog"
      footer={
        <div className="flex justify-end">
          <Button
            variant="primary"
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
          <BotModeDialogBody view={view} saving={saving} onChange={onChange} />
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

function BotModeDialogBody({
  view,
  saving,
  onChange,
}: {
  readonly view: BotModeView;
  readonly saving: boolean;
  readonly onChange: (mode: BotMode | null) => void;
}): JSX.Element {
  const useDefault = {
    label: botModeUseDefaultLabel(view.fallback, view.org),
    description: 'Follows the default when it changes.',
    mode: view.fallback.mode,
  };
  return (
    <>
      {view.overrideSupported ? (
        <BotModeChoices
          label="Mode"
          value={view.override}
          max={view.max}
          limitCopy={view.org === null ? '' : botModeLimitCopy(view.org)}
          disabled={saving}
          onChange={onChange}
          useDefault={useDefault}
          testIdPrefix="bot-mode"
        />
      ) : (
        <span className="text-s fg-secondary" data-testid="bot-mode-built-in">
          This Bot always uses the default: {botModeLabel(view.fallback.mode)}.
          Change the default in Settings › Permissions.
        </span>
      )}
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
