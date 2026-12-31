'use client';

import { useState, type JSX, type ReactNode } from 'react';
import type { BotMode, EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  Button,
  DialogModal,
  ErrorState,
  Heading,
  Notice,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { botModeLimitCopy, type BotModeOrgScope } from './bot-mode-copy';
import { BotModeChoices, BotModeChoicesSkeleton } from './BotModeChoices';
import {
  BotModeInForce,
  BotModeSettingFrame,
  type BotModeSettingLayout,
} from './BotModeSettingFrame';

export interface BotModeView {
  readonly effective: EffectiveBotMode;
  readonly override: BotMode | null;
  readonly max: BotMode | null;
  readonly org: BotModeOrgScope | null;
}

export interface BotModeSettingProps {
  readonly view: BotModeView | null;
  readonly loadFailed: boolean;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (mode: BotMode | null) => void;
  readonly context?: ReactNode;
}

export function BotModeSetting({
  layout = 'field',
  ...props
}: BotModeSettingProps & {
  readonly layout?: BotModeSettingLayout;
}): JSX.Element {
  return (
    <BotModeSettingFrame
      layout={layout}
      description="How much this Bot does on its own. A change saves right away. Choosing Autopilot asks you to confirm first."
    >
      <BotModeControls {...props} />
    </BotModeSettingFrame>
  );
}

export interface BotModeDialogProps extends BotModeSettingProps {
  readonly botName: string;
  readonly onClose: () => void;
}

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
        <BotModeControls
          view={view}
          loadFailed={loadFailed}
          saving={saving}
          saveFailed={saveFailed}
          onRetry={onRetry}
          onChange={onChange}
          context={context}
          onAutopilotPendingChange={setAutopilotPending}
        />
      </div>
    </DialogModal>
  );
}

function BotModeControls({
  view,
  loadFailed,
  saving,
  saveFailed,
  onRetry,
  onChange,
  context,
  onAutopilotPendingChange,
}: BotModeSettingProps & {
  readonly onAutopilotPendingChange?: (pending: boolean) => void;
}): JSX.Element {
  return (
    <>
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
        <BotModeEditor
          view={view}
          saving={saving}
          onChange={onChange}
          {...(onAutopilotPendingChange === undefined
            ? {}
            : { onAutopilotPendingChange })}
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
    </>
  );
}

function botModeChoiceWrites(view: BotModeView, mode: BotMode | null): boolean {
  if (mode === view.override) return false;
  return view.override !== null || mode !== view.effective.mode;
}

function BotModeEditor({
  view,
  saving,
  onChange,
  onAutopilotPendingChange,
}: {
  readonly view: BotModeView;
  readonly saving: boolean;
  readonly onChange: (mode: BotMode | null) => void;
  readonly onAutopilotPendingChange?: (pending: boolean) => void;
}): JSX.Element {
  return (
    <>
      <BotModeChoices
        label="Bot mode"
        value={view.override ?? view.effective.mode}
        max={view.max}
        limitCopy={view.org === null ? '' : botModeLimitCopy(view.org)}
        disabled={saving}
        onChange={(mode): void => {
          if (botModeChoiceWrites(view, mode)) onChange(mode);
        }}
        testIdPrefix="bot-mode"
        autopilotConfirm="button"
        {...(onAutopilotPendingChange === undefined
          ? {}
          : { onAutopilotPendingChange })}
      />
      <BotModeInForce effective={view.effective} org={view.org} />
    </>
  );
}
