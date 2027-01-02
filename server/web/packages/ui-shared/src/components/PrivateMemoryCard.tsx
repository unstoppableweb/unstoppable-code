import { useId, type JSX } from 'react';
import { InfoIcon } from '../icons/InfoIcon';
import { Button } from '../primitives/Button';
import { Disclosure } from '../primitives/Disclosure';
import { SettingsRowsRow } from './settings/SettingsRows';
import { Stack } from '../primitives/Stack';
import { Surface } from '../primitives/Surface';
import { ToggleSwitch, ToggleSwitchField } from '../primitives/ToggleSwitch';
import { ErrorBanner } from '../primitives/StatusBlocks';
import { Tooltip } from '../primitives/Tooltip';

const PRIVATE_MEMORY_LABEL = 'Private memory';

const PRIVATE_MEMORY_EXPLANATION =
  "Agents won't use memory from other projects or your organization. New memories stay here.";

const PRIVATE_MEMORY_ON_HINT = `${PRIVATE_MEMORY_LABEL} on`;

function privateMemoryManagedLabel(organizationName?: string | null): string {
  const name = organizationName?.trim();
  return name ? `Managed by ${name}` : 'Managed by your organization';
}

export interface PrivateMemoryCardProps {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly disabled?: boolean;
  readonly managed?: boolean;
  readonly organizationName?: string | null;
  readonly error?: string | null;
  readonly surface?: 'card' | 'inline';
  readonly dataTestId?: string;
}

export function PrivateMemoryCard({
  checked,
  onChange,
  disabled = false,
  managed = false,
  organizationName,
  error,
  surface = 'card',
  dataTestId = 'private-memory',
}: PrivateMemoryCardProps): JSX.Element {
  const switchId = useId();
  return (
    <Surface
      variant={surface === 'card' ? 'outline' : 'section'}
      padding={surface === 'card' ? 'default' : 'none'}
      data-testid={dataTestId}
      data-managed={managed ? 'true' : undefined}
    >
      <Stack gap="inline">
        <SettingsRowsRow
          label={PRIVATE_MEMORY_LABEL}
          htmlFor={switchId}
          description={
            <div className="flex flex-col gap-1">
              <p>{PRIVATE_MEMORY_EXPLANATION}</p>
              {managed && (
                <p data-testid={`${dataTestId}-managed`}>
                  {privateMemoryManagedLabel(organizationName)}
                </p>
              )}
            </div>
          }
          control={
            <ToggleSwitch
              id={switchId}
              checked={checked}
              disabled={disabled || managed}
              label={PRIVATE_MEMORY_LABEL}
              onChange={onChange}
              dataTestId={`${dataTestId}-toggle`}
            />
          }
        />
        <ErrorBanner
          errorSource="private-memory-card"
          className=""
          error={error}
          testId={`${dataTestId}-error`}
        />
      </Stack>
    </Surface>
  );
}

export interface PrivateMemoryAdvancedOptionProps extends Omit<
  PrivateMemoryCardProps,
  'surface' | 'error'
> {
  readonly disclosureTestId?: string;
}

export function PrivateMemoryAdvancedOption({
  disclosureTestId,
  ...cardProps
}: PrivateMemoryAdvancedOptionProps): JSX.Element {
  return (
    <Disclosure
      label="Advanced"
      dataTestId={disclosureTestId ?? 'advanced-disclosure'}
      hint={cardProps.checked ? PRIVATE_MEMORY_ON_HINT : null}
    >
      <PrivateMemoryCard surface="inline" {...cardProps} />
    </Disclosure>
  );
}

export interface PrivateMemoryInlineToggleProps {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
}

export function PrivateMemoryInlineToggle({
  checked,
  onChange,
  disabled = false,
  dataTestId = 'private-memory',
}: PrivateMemoryInlineToggleProps): JSX.Element {
  return (
    <div
      data-testid={dataTestId}
      className="flex min-w-0 items-center gap-1 pointer-coarse:gap-3"
    >
      <ToggleSwitchField
        checked={checked}
        disabled={disabled}
        size="sm"
        label={PRIVATE_MEMORY_LABEL}
        caption={
          <span className="pl-0.5 select-none">{PRIVATE_MEMORY_LABEL}</span>
        }
        onChange={onChange}
        dataTestId={`${dataTestId}-toggle`}
      />
      <Tooltip
        label={
          <span className="block max-w-56 text-balance">
            {PRIVATE_MEMORY_EXPLANATION}
          </span>
        }
        tone="inverse"
        showOnTouch
        showOnPress
      >
        <Button
          type="button"
          variant="ghost"
          size="2xs"
          iconOnly
          data-testid={`${dataTestId}-info`}
          aria-label={`About ${PRIVATE_MEMORY_LABEL}`}
        >
          <InfoIcon />
        </Button>
      </Tooltip>
    </div>
  );
}
