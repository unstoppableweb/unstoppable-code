'use client';

import { useState, type JSX, type ReactNode } from 'react';
import {
  Button,
  DialogModal,
  ErrorBanner,
  FormField,
  SettingsSelect,
} from '@canopy/ui-shared/components';
import { useSettingsPrivacy } from '../host';
import {
  MESSAGING_CHANGE_COMPUTER_LABEL,
  MESSAGING_COMPUTER_LABEL,
  MESSAGING_COMPUTER_PLACEHOLDER,
  messagingChangeComputerMessage,
} from './messaging-apps-copy';

export interface MessagingComputerOption {
  readonly value: string;
  readonly label: string;
  readonly online: boolean;
}

export function firstOnlineComputer(
  options: readonly MessagingComputerOption[],
): string | null {
  return options.find((option) => option.online)?.value ?? null;
}

export function MessagingComputerPicker({
  options,
  value,
  onChange,
  testId,
}: {
  readonly options: readonly MessagingComputerOption[];
  readonly value: string | null;
  readonly onChange: (value: string) => void;
  readonly testId: string;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  return (
    <FormField label={MESSAGING_COMPUTER_LABEL}>
      <SettingsSelect
        aria-label={MESSAGING_COMPUTER_LABEL}
        placeholder={MESSAGING_COMPUTER_PLACEHOLDER}
        width="wide"
        options={options}
        value={value}
        onValueChange={onChange}
        replayPrivacy={{ blockClassName: privacy.blockClassName }}
        data-testid={testId}
      />
    </FormField>
  );
}

export interface MessagingConnectDialogProps {
  readonly title: string;
  readonly message: ReactNode;
  readonly computers?: {
    readonly options: readonly MessagingComputerOption[];
    readonly value: string | null;
    readonly onChange: (value: string) => void;
  };
  readonly footnote?: ReactNode;
  readonly confirmLabel: string;
  readonly confirmDisabled?: boolean;
  readonly busy?: boolean;
  readonly busyLabel?: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly error?: string | null;
  readonly errorSource?: string;
  readonly testIdPrefix: string;
}

export function MessagingConnectDialog({
  title,
  message,
  computers,
  footnote,
  confirmLabel,
  confirmDisabled = false,
  busy = false,
  busyLabel,
  onConfirm,
  onCancel,
  error,
  errorSource,
  testIdPrefix,
}: MessagingConnectDialogProps): JSX.Element {
  return (
    <DialogModal
      title={title}
      subtitle={message}
      maxWidth="sm"
      onClose={onCancel}
      dataTestId={`${testIdPrefix}-connect-dialog`}
      footer={
        <>
          <Button
            size="compact"
            onClick={onCancel}
            data-testid={`${testIdPrefix}-connect-cancel`}
          >
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            aria-disabled={confirmDisabled}
            loading={busy}
            loadingLabel={busyLabel}
            loadingSpinnerOnly
            onClick={() => {
              if (!busy && !confirmDisabled) onConfirm();
            }}
            data-testid={`${testIdPrefix}-connect-confirm`}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {computers === undefined ? null : (
          <MessagingComputerPicker
            options={computers.options}
            value={computers.value}
            onChange={computers.onChange}
            testId={`${testIdPrefix}-connect-computer`}
          />
        )}
        {footnote === undefined ? null : (
          <p className="text-s fg-secondary">{footnote}</p>
        )}
        {error === undefined || error === null ? null : (
          <ErrorBanner
            errorSource={errorSource ?? `${testIdPrefix}-connect`}
            className=""
            error={error}
          />
        )}
      </div>
    </DialogModal>
  );
}

export interface MessagingChangeComputerDialogProps {
  readonly who: ReactNode;
  readonly options: readonly MessagingComputerOption[];
  readonly saving: boolean;
  readonly onSave: (value: string) => Promise<boolean>;
  readonly onCancel: () => void;
  readonly error?: string | null;
  readonly errorSource?: string;
  readonly testIdPrefix: string;
}

export function MessagingChangeComputerDialog({
  who,
  options,
  saving,
  onSave,
  onCancel,
  error,
  errorSource,
  testIdPrefix,
}: MessagingChangeComputerDialogProps): JSX.Element {
  const [value, setValue] = useState(() => firstOnlineComputer(options));
  return (
    <DialogModal
      title={MESSAGING_CHANGE_COMPUTER_LABEL}
      subtitle={
        typeof who === 'string' ? messagingChangeComputerMessage(who) : who
      }
      maxWidth="sm"
      onClose={onCancel}
      dataTestId={`${testIdPrefix}-change-dialog`}
      footer={
        <>
          <Button
            size="compact"
            onClick={onCancel}
            data-testid={`${testIdPrefix}-change-cancel`}
          >
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            aria-disabled={value === null}
            loading={saving}
            loadingLabel="Saving…"
            loadingSpinnerOnly
            onClick={() => {
              if (saving || value === null) return;
              void onSave(value);
            }}
            data-testid={`${testIdPrefix}-change-save`}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <MessagingComputerPicker
          options={options}
          value={value}
          onChange={setValue}
          testId={`${testIdPrefix}-change-computer`}
        />
        {error === undefined || error === null ? null : (
          <ErrorBanner
            errorSource={errorSource ?? `${testIdPrefix}-change`}
            className=""
            error={error}
          />
        )}
      </div>
    </DialogModal>
  );
}
