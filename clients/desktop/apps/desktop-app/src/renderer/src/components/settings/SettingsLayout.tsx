import {
  SETTINGS_CONTROL_WIDTH_CLASS,
  type SettingsControlWidth,
} from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { replayBlockClassFor } from '@canopy/desktop-instrumentation/posthog-replay-surfaces';
import {
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  ChoiceList,
  ChoiceField,
  Heading,
  SettingsBackButton,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsSubRow,
  Skeleton,
  TextArea,
  ToggleSwitch,
  TextInput,
  SegmentedControl,
  type SegmentedControlProps,
  type SettingsRowsGroupProps,
} from '@canopy/ui-shared/components';
import { PageHeader } from '@canopy/ui-shared/primitives/PageHeader';
import { SettingsPageColumn } from '@canopy/ui-shared/components/settings/SettingsPageColumn';
import {
  forwardRef,
  useContext,
  type InputHTMLAttributes,
  type JSX,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import { SettingsReplayPrivacyContext } from './settings-replay-privacy';

interface SettingsPageProps {
  readonly title: string;
  readonly titleHidden?: boolean;
  readonly description?: ReactNode;
  readonly headerTrailing?: ReactNode;
  readonly back?: {
    readonly label: string;
    readonly onClick: () => void;
  };
  readonly dataTestId?: string;
  readonly fill?: boolean;
  readonly children?: ReactNode;
}

export function SettingsPage({
  title,
  titleHidden = false,
  description,
  headerTrailing,
  back,
  dataTestId,
  fill = false,
  children,
}: SettingsPageProps): JSX.Element {
  const replayBlockClass = replayBlockClassFor(
    useContext(SettingsReplayPrivacyContext),
  );

  const contentClass = fill
    ? 'flex grow basis-0 flex-col gap-10'
    : 'flex flex-col gap-10';
  return (
    <SettingsPageColumn>
      <div data-testid={dataTestId} className="flex flex-1 flex-col gap-6">
        {titleHidden ? (
          <Heading level={1} variant="page" className="sr-only">
            {title}
          </Heading>
        ) : (
          <div className="flex flex-col gap-2">
            {back ? (
              <SettingsBackButton
                label={back.label}
                onClick={back.onClick}
                dataTestId="settings-page-back"
              />
            ) : null}
            <PageHeader
              inset="none"
              headingLevel="h1"
              reserveActions
              title={title}
              description={description}
              actions={headerTrailing ? headerTrailing : undefined}
            />
          </div>
        )}
        <div
          className={
            replayBlockClass
              ? `${replayBlockClass} ${contentClass}`
              : contentClass
          }
        >
          {children}
        </div>
      </div>
    </SettingsPageColumn>
  );
}

const noop = (): void => undefined;

const DEFAULT_LOADING_ROWS = 3;

const SAMPLE_SETTING_ROWS = [
  { label: 'Email updates', description: 'Send a summary once a week' },
  { label: 'Sound', description: 'Play a sound when a task ends' },
  { label: 'Show previews', description: 'Show message text in alerts' },
] as const;

function SampleSettingRows({ rows }: { readonly rows: number }): JSX.Element {
  const count = Math.max(1, Math.floor(rows));
  return (
    <SettingsRowsGroup>
      {Array.from({ length: count }, (_, index) => {
        const sample =
          SAMPLE_SETTING_ROWS[index % SAMPLE_SETTING_ROWS.length] ??
          SAMPLE_SETTING_ROWS[0];
        return (
          <SettingsRowsRow
            key={index}
            label={sample.label}
            description={sample.description}
            control={
              <ToggleSwitch
                checked={false}
                label={sample.label}
                onChange={noop}
              />
            }
          />
        );
      })}
    </SettingsRowsGroup>
  );
}

const SAMPLE_DESCRIPTION = 'A short sample description';

interface SettingsLoadingProps {
  readonly variant?: 'form' | 'spinner';
  readonly rows?: number;
  readonly dataTestId?: string;
}

export function SettingsLoading({
  variant = 'form',
  rows = DEFAULT_LOADING_ROWS,
  dataTestId = 'settings-loading',
}: SettingsLoadingProps): JSX.Element {
  if (variant === 'spinner') {
    return (
      <div className="flex min-h-40 flex-col" data-testid={dataTestId}>
        <DelayedLoadingPlaceholder>
          <CenteredLoadingSpinner />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }
  return (
    <div data-testid={dataTestId}>
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label="Loading settings"
          testId="settings-skeleton-form"
          className="w-full"
        >
          <SampleSettingRows rows={rows} />
        </Skeleton>
      </DelayedLoadingPlaceholder>
    </div>
  );
}

export function SettingsDescriptionLoading({
  dataTestId,
}: {
  readonly dataTestId?: string;
}): JSX.Element {
  const visible = useDelayedFlag(true, LOADING_PLACEHOLDER_DELAY_MS);
  return (
    <span className={visible ? undefined : 'invisible'}>
      <Skeleton loading label="Loading" testId={dataTestId}>
        <span>{SAMPLE_DESCRIPTION}</span>
      </Skeleton>
    </span>
  );
}

export function SettingsPageMessage({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return <p className="text-s fg-secondary">{children}</p>;
}

export const SettingsSection = SettingsRowsSection;

interface SettingsGroupProps extends Pick<
  SettingsRowsGroupProps,
  | 'children'
  | 'dataTestId'
  | 'ariaLabel'
  | 'disabled'
  | 'fill'
  | 'surface'
  | 'rowEnterMotion'
> {
  readonly blockFromReplay?: boolean;
}

export function SettingsGroup({
  blockFromReplay = false,
  ...props
}: SettingsGroupProps): JSX.Element {
  return (
    <SettingsRowsGroup
      {...props}
      replayPrivacy={
        blockFromReplay
          ? { blockClassName: POSTHOG_REPLAY_BLOCK_CLASS }
          : undefined
      }
    />
  );
}

export const SettingsRow = SettingsRowsRow;

export const SettingsSubRow = SettingsRowsSubRow;

type SettingsFieldWidth = SettingsControlWidth | 'full';

const FIELD_WIDTH_CLASS_NAMES: Record<SettingsFieldWidth, string> = {
  ...SETTINGS_CONTROL_WIDTH_CLASS,
  full: 'w-full',
};

export interface SettingsTextFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'className' | 'size'
> {
  readonly width?: SettingsFieldWidth;
  readonly mono?: boolean;
  readonly trailing?: ReactNode;
}

export const SettingsTextField = forwardRef<
  HTMLInputElement,
  SettingsTextFieldProps
>(function SettingsTextField(
  { width = 'wide', mono = false, ...props },
  ref,
): JSX.Element {
  return (
    <span className={`inline-flex shrink-0 ${FIELD_WIDTH_CLASS_NAMES[width]}`}>
      <TextInput ref={ref} {...props} density="settings" mono={mono} />
    </span>
  );
});

export interface SettingsTextAreaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'className'
> {
  readonly mono?: boolean;
}

export const SettingsTextArea = forwardRef<
  HTMLTextAreaElement,
  SettingsTextAreaProps
>(function SettingsTextArea({ mono = false, ...props }, ref): JSX.Element {
  return <TextArea ref={ref} {...props} mono={mono} className="block" />;
});

export interface SettingsRadioOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
}

interface SettingsRadioGroupProps<T extends string> {
  readonly name: string;
  readonly value: T | null;
  readonly options: readonly SettingsRadioOption<T>[];
  readonly onChange: (next: T) => void;
  readonly label: string;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
}

export function SettingsRadioGroup<T extends string>({
  name,
  value,
  options,
  onChange,
  label,
  disabled,
  dataTestId,
}: SettingsRadioGroupProps<T>): JSX.Element {
  return (
    <ChoiceList kind="radio" aria-label={label} data-testid={dataTestId}>
      {options.map((option) => (
        <ChoiceField
          key={option.value}
          layout="row"
          kind="radio"
          name={name}
          value={option.value}
          checked={value === option.value}
          disabled={disabled || option.disabled}
          onChange={() => onChange(option.value)}
          data-testid={option.dataTestId}
          label={
            <>
              <span className="block font-medium">{option.label}</span>
              {option.description ? (
                <span className="block text-xs text-pretty fg-secondary">
                  {option.description}
                </span>
              ) : null}
            </>
          }
        />
      ))}
    </ChoiceList>
  );
}

export function SettingsSegmentedControl<T extends string>(
  props: Omit<SegmentedControlProps<T>, 'width'>,
): JSX.Element {
  return <SegmentedControl {...props} width="control" />;
}
