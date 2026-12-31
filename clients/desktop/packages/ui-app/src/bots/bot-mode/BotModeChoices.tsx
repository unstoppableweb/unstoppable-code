'use client';

import { useEffect, useId, useState, type JSX } from 'react';
import {
  BOT_MODE_DEFAULT,
  isBotModeAbove,
  type BotMode,
} from '@canopy/protocol/bots/bot-mode';
import {
  Button,
  ChoiceField,
  ChoiceList,
  DelayedLoadingPlaceholder,
  FormField,
  Notice,
  Skeleton,
  Stack,
  TextInput,
} from '@canopy/ui-shared/components';
import type { IconSize } from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOPILOT_CONFIRM_WORD,
  AUTOPILOT_WILL,
  BOT_MODE_COPY,
  BOT_MODE_ICON,
  BOT_MODE_ORDER,
} from './bot-mode-copy';

/**
 * A mode's icon. Autopilot's is in the accent (CAN-10414): an offer of it,
 * the picker's row and the confirmation read as friendly, not as a warning.
 */
export function BotModeGlyph({
  mode,
  size = 'md',
}: {
  readonly mode: BotMode;
  readonly size?: IconSize;
}): JSX.Element {
  const Icon = BOT_MODE_ICON[mode];
  return (
    <Icon
      size={size}
      aria-hidden
      className={`shrink-0 ${mode === 'autopilot' ? 'fg-accent' : 'fg-secondary'}`}
    />
  );
}

/**
 * How Autopilot is confirmed. `button`: one primary button beside Cancel,
 * for one Bot (Sergii's override, CAN-10414). `typed`: the typed word, for a
 * setting that covers many Bots (a default or an organization's limit).
 */
export type AutopilotConfirmKind = 'button' | 'typed';

/**
 * What turning Autopilot on means and, while `onConfirm` is set, its
 * confirmation. It is the only way the Bot mode UI turns Autopilot on (or
 * raises an organization's limit to it); main and the server accept any
 * mode, so this is a deliberate pause, not the enforcement. CAN-10414: it
 * reads as a friendly explanation (accent glyph, primary button), and the
 * list of what Autopilot does always shows before it is turned on.
 */
export function AutopilotConfirm({
  onConfirm,
  confirm,
  onCancel,
  confirmLabel = 'Turn on Autopilot',
  heading = 'With Autopilot, this Bot handles these on its own:',
  testIdPrefix,
}: {
  readonly onConfirm: (() => void) | null;
  readonly confirm: AutopilotConfirmKind;
  /** `button` only: Cancel, back to the choice before it. */
  readonly onCancel?: () => void;
  readonly confirmLabel?: string;
  /** The list's lead-in; a default or a limit names Bots, not this Bot. */
  readonly heading?: string;
  readonly testIdPrefix: string;
}): JSX.Element {
  const [typed, setTyped] = useState('');
  const inputId = useId();
  return (
    <Notice
      intent="neutral"
      icon={<BotModeGlyph mode="autopilot" size="sm" />}
      title={heading}
      titleLayout="stacked"
      data-testid={`${testIdPrefix}-autopilot-details`}
    >
      <Stack gap="inline">
        <ul className="list-disc pl-5">
          {AUTOPILOT_WILL.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <span>
          It only stops at what it can’t do for you: logins, your devices,
          GitHub branch protection.
        </span>
        {onConfirm === null ? null : confirm === 'button' ? (
          <div className="flex items-center gap-2">
            {onCancel === undefined ? null : (
              <Button
                variant="secondary"
                size="compact"
                onClick={onCancel}
                data-testid={`${testIdPrefix}-autopilot-cancel`}
              >
                Cancel
              </Button>
            )}
            <Button
              variant="primary"
              size="compact"
              onClick={onConfirm}
              data-testid={`${testIdPrefix}-autopilot-confirm`}
            >
              {confirmLabel}
            </Button>
          </div>
        ) : (
          <FormField
            label={`Type ${AUTOPILOT_CONFIRM_WORD} to turn it on`}
            id={inputId}
          >
            <div className="flex items-center gap-2">
              <TextInput
                id={inputId}
                density="compact"
                value={typed}
                placeholder={AUTOPILOT_CONFIRM_WORD}
                autoComplete="off"
                onChange={(event): void => setTyped(event.target.value)}
                data-testid={`${testIdPrefix}-autopilot-confirm-input`}
              />
              <Button
                variant="primary"
                size="compact"
                disabled={typed !== AUTOPILOT_CONFIRM_WORD}
                onClick={onConfirm}
                data-testid={`${testIdPrefix}-autopilot-confirm`}
              >
                {confirmLabel}
              </Button>
            </div>
          </FormField>
        )}
      </Stack>
    </Notice>
  );
}

export interface BotModeChoicesProps {
  /** The accessible name of the radio group. */
  readonly label: string;
  /** The chosen mode; `null` chooses the "use default" row. */
  readonly value: BotMode | null;
  /** Modes above it are disabled with `limitCopy`; `null` is no limit. */
  readonly max: BotMode | null;
  readonly limitCopy: string;
  readonly disabled?: boolean;
  readonly onChange: (mode: BotMode | null) => void;
  /** A first row that follows a default instead of a fixed mode. */
  readonly useDefault?: {
    readonly label: string;
    readonly description: string;
    /** The mode it follows now, for its icon; none when that varies. */
    readonly mode?: BotMode;
  };
  readonly testIdPrefix: string;
  /** How choosing Autopilot is confirmed: `button` for one Bot. */
  readonly autopilotConfirm: AutopilotConfirmKind;
  /** The Autopilot step's lead-in, for a default that covers many Bots. */
  readonly autopilotHeading?: string;
  /**
   * Told while the Autopilot confirmation waits, so a host with its own
   * primary button steps it down: one primary shows at a time.
   */
  readonly onAutopilotPendingChange?: (pending: boolean) => void;
}

/**
 * The four modes as radio rows, optionally led by "Use … default". Choosing
 * Autopilot (when it isn't already chosen) only opens its confirmation;
 * `onChange('autopilot')` runs from its button, and Cancel goes back, as
 * does clicking the row of `value`: `onChange` never reports `value`.
 */
export function BotModeChoices({
  label,
  value,
  max,
  limitCopy,
  disabled = false,
  onChange,
  useDefault,
  testIdPrefix,
  autopilotConfirm,
  autopilotHeading,
  onAutopilotPendingChange,
}: BotModeChoicesProps): JSX.Element {
  const [pendingAutopilot, setPendingAutopilot] = useState(false);
  // A limit read while the step is open that now forbids Autopilot closes it,
  // so its button can't save a mode the row no longer offers.
  const autopilotAllowed = max === null || !isBotModeAbove('autopilot', max);
  const pending = pendingAutopilot && autopilotAllowed;
  useEffect(() => {
    if (!autopilotAllowed) setPendingAutopilot(false);
  }, [autopilotAllowed]);
  const chosen = pending ? 'autopilot' : value;
  useEffect(() => {
    if (!pending || onAutopilotPendingChange === undefined) return undefined;
    onAutopilotPendingChange(true);
    return (): void => onAutopilotPendingChange(false);
  }, [pending, onAutopilotPendingChange]);
  return (
    <div className="flex flex-col gap-3">
      <ChoiceList aria-label={label} kind="radio">
        {useDefault === undefined ? null : (
          <ChoiceField
            kind="radio"
            layout="row"
            {...(useDefault.mode === undefined
              ? {}
              : { leading: <BotModeGlyph mode={useDefault.mode} /> })}
            label={useDefault.label}
            description={useDefault.description}
            checked={chosen === null}
            disabled={disabled}
            onChange={(): void => {
              setPendingAutopilot(false);
              // Back to the saved choice: only the Autopilot step closes.
              if (value !== null) onChange(null);
            }}
            data-testid={`${testIdPrefix}-use-default`}
          />
        )}
        {BOT_MODE_ORDER.map((mode) => {
          const aboveMax = max !== null && isBotModeAbove(mode, max);
          return (
            <ChoiceField
              key={mode}
              kind="radio"
              layout="row"
              leading={<BotModeGlyph mode={mode} />}
              label={BOT_MODE_COPY[mode].label}
              description={
                aboveMax ? limitCopy : BOT_MODE_COPY[mode].description
              }
              disabled={disabled || aboveMax}
              checked={chosen === mode}
              onChange={(): void => {
                if (mode === 'autopilot' && value !== 'autopilot') {
                  setPendingAutopilot(true);
                  return;
                }
                setPendingAutopilot(false);
                // Back to the saved choice: only the Autopilot step closes.
                if (mode !== value) onChange(mode);
              }}
              data-testid={`${testIdPrefix}-${mode}`}
            />
          );
        })}
      </ChoiceList>
      {chosen === 'autopilot' ? (
        <AutopilotConfirm
          testIdPrefix={testIdPrefix}
          confirm={autopilotConfirm}
          onCancel={(): void => setPendingAutopilot(false)}
          {...(autopilotHeading === undefined
            ? {}
            : { heading: autopilotHeading })}
          onConfirm={
            pending
              ? (): void => {
                  setPendingAutopilot(false);
                  onChange('autopilot');
                }
              : null
          }
        />
      ) : null}
    </div>
  );
}

/** The four modes, measured, while the saved choice is on its way. */
export function BotModeChoicesSkeleton({
  label,
  testId,
}: {
  readonly label: string;
  readonly testId: string;
}): JSX.Element {
  return (
    <DelayedLoadingPlaceholder>
      <Skeleton loading label={label} testId={testId}>
        <BotModeChoices
          label={label}
          value={BOT_MODE_DEFAULT}
          max={null}
          limitCopy=""
          disabled
          onChange={(): void => undefined}
          autopilotConfirm="button"
          testIdPrefix={`${testId}-sample`}
        />
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}
