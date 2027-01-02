import type { JSX, ReactNode } from 'react';
import type { DevicePlatform } from '@canopy/protocol/device-relay';
import {
  Button,
  EmptyState,
  ErrorBanner,
  ListRow,
  ListRowStatic,
  LoadingSpinner,
  Notice,
  Stack,
} from '@canopy/ui-shared/components';
import { RemoteControlPairingCode } from '@canopy/ui-shared/components/RemoteControlPairingCode';
import { MacbookIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { platformLabel } from './remote-control-display';

export type RemoteControlPairingPresentation = 'dialog' | 'inline';

export interface RemoteControlPairingComputer {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: DevicePlatform;
}

export interface RemoteControlComputerChoice {
  readonly deviceId: string;
  readonly name: string;
  readonly online: boolean;
}

export interface RemoteControlPairingAction {
  readonly label: ReactNode;
  readonly onSelect: () => void;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly testId?: string;
}

export type RemoteControlPairingStep =
  | {
      readonly kind: 'progress';
      readonly message: ReactNode;
      readonly testId?: string;
    }
  | {
      readonly kind: 'choose';
      readonly computers: readonly RemoteControlPairingComputer[];
      readonly searching: boolean;
      readonly emptyHint: string;
      readonly relayUnavailable: boolean;
      readonly disabled: boolean;
      readonly onChoose: (computer: RemoteControlPairingComputer) => void;
    }
  | {
      readonly kind: 'computers';
      readonly description: ReactNode;
      readonly computers: readonly RemoteControlComputerChoice[];
      readonly searching: boolean;
      readonly hint: ReactNode;
      readonly connectLabel: string;
      readonly disabled?: boolean;
      readonly onConnect: (computer: RemoteControlComputerChoice) => void;
    }
  | {
      readonly kind: 'compare';
      readonly heading?: string;
      readonly instruction: ReactNode;
      readonly code: string | null;
      readonly waiting?: ReactNode;
      readonly testId?: string;
    }
  | {
      readonly kind: 'outcome';
      readonly message: ReactNode;
      readonly testId?: string;
    }
  | {
      readonly kind: 'failed';
      readonly message: string;
      readonly testId?: string;
    }
  | { readonly kind: 'content'; readonly content: ReactNode };

export interface RemoteControlPairingProps {
  readonly step: RemoteControlPairingStep;
  readonly presentation: RemoteControlPairingPresentation;
  readonly actions?: readonly RemoteControlPairingAction[];
  readonly error?: string | null;
  readonly testIdPrefix: string;
}

export function RemoteControlPairing({
  step,
  presentation,
  actions = [],
  error = null,
  testIdPrefix,
}: RemoteControlPairingProps): JSX.Element {
  if (presentation === 'inline') {
    return (
      <InlineStep step={step} actions={actions} testIdPrefix={testIdPrefix} />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <DialogStep step={step} testIdPrefix={testIdPrefix} />
      <ErrorBanner
        errorSource="remote-control-pairing"
        className=""
        error={error}
        testId={`${testIdPrefix}-error`}
      />
      {actions.length === 0 ? null : (
        <div className="flex items-center justify-end gap-2">
          {actions.map((action, index) => (
            <Button
              key={action.testId ?? index}
              variant={action.primary === true ? 'primary' : 'secondary'}
              size="lg"
              disabled={action.disabled === true}
              onClick={action.onSelect}
              data-testid={action.testId}
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

function StatusLine({
  children,
  testId,
}: {
  readonly children: ReactNode;
  readonly testId: string;
}): JSX.Element {
  return (
    <p
      role="status"
      className="flex items-center gap-2 text-s fg-secondary"
      data-testid={testId}
    >
      <LoadingSpinner tone="secondary" decorative />
      {children}
    </p>
  );
}

function DialogStep({
  step,
  testIdPrefix,
}: {
  readonly step: RemoteControlPairingStep;
  readonly testIdPrefix: string;
}): ReactNode {
  const statusTestId = `${testIdPrefix}-status`;
  switch (step.kind) {
    case 'progress':
      return (
        <StatusLine testId={step.testId ?? statusTestId}>
          {step.message}
        </StatusLine>
      );
    case 'choose':
      return (
        <ChooseComputer
          step={step}
          statusTestId={statusTestId}
          testIdPrefix={testIdPrefix}
        />
      );
    case 'computers':
      return (
        <AccountComputers
          step={step}
          statusTestId={statusTestId}
          testIdPrefix={testIdPrefix}
        />
      );
    case 'compare':
      return (
        <div className="flex flex-col gap-4" data-testid={step.testId}>
          {step.heading !== undefined ? (
            <p className="text-s font-medium fg-primary">{step.heading}</p>
          ) : null}
          <p className="text-s fg-secondary">{step.instruction}</p>
          {step.code !== null ? (
            <RemoteControlPairingCode
              code={step.code}
              size="hero"
              data-testid={`${testIdPrefix}-code`}
            />
          ) : null}
          {step.waiting !== undefined ? (
            <StatusLine testId={statusTestId}>{step.waiting}</StatusLine>
          ) : null}
        </div>
      );
    case 'outcome':
      return (
        <p
          role="status"
          className="text-s fg-primary"
          data-testid={step.testId}
        >
          {step.message}
        </p>
      );
    case 'failed':
      return (
        <ErrorBanner
          errorSource="remote-control-pairing-step"
          className=""
          testId={step.testId}
          error={step.message}
        />
      );
    case 'content':
      return step.content;
  }
}

function ChooseComputer({
  step,
  statusTestId,
  testIdPrefix,
}: {
  readonly step: Extract<RemoteControlPairingStep, { kind: 'choose' }>;
  readonly statusTestId: string;
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <>
      {step.relayUnavailable ? (
        <Notice intent="attention" title="Can't reach the connection service">
          Retrying automatically. Check your internet connection.
        </Notice>
      ) : null}
      {step.computers.length > 0 ? (
        <>
          <p className="text-s fg-secondary">
            Choose the computer you want to control from this one.
          </p>
          <ul
            aria-label="Computers ready to pair"
            className="-mx-2 flex flex-col gap-px"
            data-testid={`${testIdPrefix}-list`}
          >
            {step.computers.map((computer) => (
              <li key={computer.deviceId}>
                <ListRow
                  disabled={step.disabled}
                  onClick={() => step.onChoose(computer)}
                  data-testid={`${testIdPrefix}-option-${computer.deviceId}`}
                  icon={<MacbookIcon size={16} aria-hidden="true" />}
                  trailing={platformLabel(computer.platform)}
                >
                  <span
                    className={`${REPLAY_MASK_CLASS} ${AUTOCAPTURE_IGNORE_CLASS}`}
                  >
                    {computer.name}
                  </span>
                </ListRow>
              </li>
            ))}
          </ul>
        </>
      ) : step.searching ? (
        <StatusLine testId={statusTestId}>Looking for computers…</StatusLine>
      ) : (
        <div className="py-8">
          <EmptyState
            testId={`${testIdPrefix}-empty`}
            inset="none"
            title="No computers ready to pair"
            subtitle={step.emptyHint}
          />
        </div>
      )}
    </>
  );
}

function InlineActions({
  actions,
}: {
  readonly actions: readonly RemoteControlPairingAction[];
}): JSX.Element | null {
  if (actions.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {actions.map((action, index) => (
        <Button
          key={action.testId ?? index}
          variant={action.primary === true ? 'primary' : 'secondary'}
          size="compact"
          disabled={action.disabled === true}
          onClick={action.onSelect}
          data-testid={action.testId}
        >
          {action.label}
        </Button>
      ))}
    </div>
  );
}

function InlineStep({
  step,
  actions,
  testIdPrefix,
}: {
  readonly step: RemoteControlPairingStep;
  readonly actions: readonly RemoteControlPairingAction[];
  readonly testIdPrefix: string;
}): ReactNode {
  switch (step.kind) {
    case 'progress':
      return (
        <Stack gap="group">
          <p
            role="status"
            className="flex items-center gap-1.5 text-s fg-secondary"
            data-testid={step.testId ?? `${testIdPrefix}-status`}
          >
            <LoadingSpinner decorative />
            {step.message}
          </p>
          <InlineActions actions={actions} />
        </Stack>
      );
    case 'compare':
      return (
        <div className="flex flex-col gap-4" data-testid={step.testId}>
          {step.heading !== undefined ? (
            <p className="text-s font-medium fg-primary">{step.heading}</p>
          ) : null}
          <Stack gap="tight">
            <p className="text-s fg-secondary">{step.instruction}</p>
            {step.code !== null ? (
              <RemoteControlPairingCode
                code={step.code}
                size="inline"
                data-testid={`${testIdPrefix}-code`}
              />
            ) : null}
          </Stack>
          {step.waiting !== undefined ? (
            <p
              role="status"
              className="flex items-center gap-1.5 text-s fg-secondary"
              data-testid={`${testIdPrefix}-status`}
            >
              <LoadingSpinner decorative />
              {step.waiting}
            </p>
          ) : null}
          <InlineActions actions={actions} />
        </div>
      );
    case 'outcome':
      return (
        <div className="flex flex-col gap-4" data-testid={step.testId}>
          <p role="status" className="text-s font-medium fg-primary">
            {step.message}
          </p>
          <InlineActions actions={actions} />
        </div>
      );
    case 'failed':
      return (
        <div className="flex flex-col gap-4">
          <ErrorBanner
            errorSource="inline-step"
            className=""
            testId={step.testId}
            error={step.message}
          />
          <InlineActions actions={actions} />
        </div>
      );
    case 'choose':
      return (
        <div className="flex flex-col gap-4">
          <ChooseComputer
            step={step}
            statusTestId={`${testIdPrefix}-status`}
            testIdPrefix={testIdPrefix}
          />
          <InlineActions actions={actions} />
        </div>
      );
    case 'computers':
      return (
        <div className="flex flex-col gap-4">
          <AccountComputers
            step={step}
            statusTestId={`${testIdPrefix}-status`}
            testIdPrefix={testIdPrefix}
          />
          <InlineActions actions={actions} />
        </div>
      );
    case 'content':
      return step.content;
  }
}

function AccountComputers({
  step,
  statusTestId,
  testIdPrefix,
}: {
  readonly step: Extract<RemoteControlPairingStep, { kind: 'computers' }>;
  readonly statusTestId: string;
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-s text-pretty fg-secondary">{step.description}</p>
      {step.computers.length > 0 ? (
        <ul
          aria-label="Computers"
          className="-mx-2 flex flex-col gap-px"
          data-testid={`${testIdPrefix}-computers`}
        >
          {step.computers.map((computer) => (
            <li key={computer.deviceId}>
              <ListRowStatic
                disabled={!computer.online}
                icon={<MacbookIcon size={16} aria-hidden="true" />}
                description={computer.online ? 'Online' : 'Offline'}
                actionsReveal={false}
                data-testid={`${testIdPrefix}-computer-${computer.deviceId}`}
                actions={
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={step.disabled === true || !computer.online}
                    onClick={() => step.onConnect(computer)}
                    aria-label={`${step.connectLabel} ${computer.name}`}
                    data-testid={`${testIdPrefix}-connect-${computer.deviceId}`}
                  >
                    {step.connectLabel}
                  </Button>
                }
              >
                {computer.name}
              </ListRowStatic>
            </li>
          ))}
        </ul>
      ) : step.searching ? (
        <StatusLine testId={statusTestId}>Looking for computers…</StatusLine>
      ) : null}
      <p
        className="text-s text-pretty fg-secondary"
        data-testid={`${testIdPrefix}-hint`}
      >
        {step.hint}
      </p>
    </div>
  );
}
