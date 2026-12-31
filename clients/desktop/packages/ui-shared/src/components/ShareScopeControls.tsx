import { ListRow } from '../primitives/ListRow';
import { Stack, type SpaceRole } from '../primitives/Stack';
import {
  Children,
  useRef,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { ShareAudience } from '@canopy/protocol/sharing';
import { Lock } from '../icons/AppIcons';
import {
  type SelectableShareAudience,
  shareAudienceLabel,
} from '../lib/share-audience-label';
import { CenteredLoadingSpinner } from '../primitives/CenteredLoadingSpinner';
import { ChoiceMark } from '../primitives/Choice';
import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import { DisplayAvatar } from '../primitives/DisplayAvatar';
import { Fieldset } from '../primitives/Fieldset';
import { OverlayScrollArea } from '../primitives/OverlayScrollArea';
import { SearchEmptyState, SearchField } from '../primitives/SearchField';
import {
  SegmentedControl,
  type SegmentedControlOption,
} from '../primitives/SegmentedControl';
import { ErrorBanner } from '../primitives/StatusBlocks';
import type { TooltipLink } from '../primitives/Tooltip';

export {
  type SelectableShareAudience,
  shareAudienceLabel,
} from '../lib/share-audience-label';

export interface ShareTarget {
  readonly id: string;
  readonly name: string;
  readonly organizationId?: string;
  readonly secondaryLabel?: string;
  readonly memberCount?: number;
}

export interface ShareScopeUnavailableReason {
  readonly label: string;
  readonly action?: TooltipLink;
  readonly testId?: string;
}

export interface ShareScopeSelectorOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
  readonly describedBy?: string;
  readonly unavailable?: ShareScopeUnavailableReason;
  readonly locked?: boolean;
}

export interface ShareScopeSelectorProps<T extends string> {
  legend: string;
  value: T | null;
  onChange: (next: T) => void;
  options: readonly ShareScopeSelectorOption<T>[];
  disabled?: boolean;
  dataTestId?: string;
  children?: ReactNode;
  contentGap?: SpaceRole;
}

function segmentForShareScope<T extends string>(
  {
    value,
    label,
    disabled,
    describedBy,
    unavailable,
    locked,
  }: ShareScopeSelectorOption<T>,
  groupDisabled: boolean,
  dataTestId: string | undefined,
): SegmentedControlOption<T> {
  const optionTestId =
    dataTestId === undefined ? undefined : `${dataTestId}-${value}`;
  const explained = disabled === true && !groupDisabled;
  const action = explained ? unavailable?.action : undefined;
  return {
    value,
    label,
    describedBy,
    dataTestId: optionTestId,
    ...(locked === true
      ? {
          leading: (
            <Lock
              aria-hidden
              className="size-3 shrink-0"
              data-testid={
                optionTestId === undefined ? undefined : `${optionTestId}-lock`
              }
            />
          ),
        }
      : {}),
    ...(explained && unavailable !== undefined
      ? {
          unavailable: true,
          tooltip: (
            <span data-testid={unavailable.testId}>{unavailable.label}</span>
          ),
          tooltipLink: action,
          onUnavailablePress:
            action !== undefined && 'onClick' in action
              ? action.onClick
              : undefined,
        }
      : { disabled }),
  };
}

export function ShareScopeSelector<T extends string>({
  legend,
  value,
  onChange,
  options,
  disabled = false,
  dataTestId,
  children,
  contentGap,
}: ShareScopeSelectorProps<T>): JSX.Element {
  const optionsRow = (
    <SegmentedControl<T>
      label={legend}
      semantics="radio"
      width="content"
      touchTarget
      value={value}
      disabled={disabled}
      onChange={onChange}
      options={options.map((option) =>
        segmentForShareScope(option, disabled, dataTestId),
      )}
    />
  );
  return (
    <Fieldset
      role="none"
      gap="control"
      data-testid={dataTestId}
      legend={<span className="text-s font-medium fg-primary">{legend}</span>}
    >
      <div className="text-s">
        {contentGap === undefined ? (
          <>
            {optionsRow}
            {children}
          </>
        ) : (
          <Stack gap={contentGap}>
            <div>{optionsRow}</div>
            {Children.map(children, (child) => (
              <div className="empty:hidden">{child}</div>
            ))}
          </Stack>
        )}
      </div>
    </Fieldset>
  );
}

const SHARE_AUDIENCE_ORDER: readonly SelectableShareAudience[] = [
  'team',
  'organization',
  'public',
];

export interface ShareAudienceSelectorProps {
  offered: readonly ShareAudience[];
  availability: Partial<Record<ShareAudience, boolean>>;
  value: ShareAudience | null;
  onChange: (next: ShareAudience) => void;
  legend: string;
  labelForAudience?: (audience: SelectableShareAudience) => string;
  descriptions?: Partial<Record<ShareAudience, string>>;
  upgradeHint?: string;
  hint?: ReactNode;
  contentGap?: SpaceRole;
  disabled?: boolean;
  dataTestId?: string;
  keepDisabledVisible?: boolean;
  optionDescribedBy?: Partial<Record<ShareAudience, string>>;
  unavailableReasons?: Partial<
    Record<ShareAudience, Omit<ShareScopeUnavailableReason, 'testId'>>
  >;
  locked?: boolean;
}

export function ShareAudienceSelector({
  offered,
  availability,
  value,
  onChange,
  legend,
  labelForAudience = shareAudienceLabel,
  descriptions,
  upgradeHint,
  hint,
  contentGap,
  disabled = false,
  dataTestId,
  keepDisabledVisible = false,
  optionDescribedBy,
  unavailableReasons,
  locked = false,
}: ShareAudienceSelectorProps): JSX.Element | null {
  const options = SHARE_AUDIENCE_ORDER.filter((audience) =>
    offered.includes(audience),
  );
  if (options.length === 0) return null;
  const description = value === null ? undefined : descriptions?.[value];
  const usable = options.filter((audience) => availability[audience] !== false);
  if (options.length === 1 || (usable.length <= 1 && !keepDisabledVisible)) {
    if (description === undefined || description === '') return null;
    return (
      <p
        className="text-xs fg-secondary"
        data-testid={
          dataTestId === undefined ? undefined : `${dataTestId}-description`
        }
      >
        {description}
      </p>
    );
  }
  return (
    <ShareScopeSelector<ShareAudience>
      contentGap={contentGap}
      legend={legend}
      value={value}
      onChange={onChange}
      disabled={disabled}
      options={options.map((audience) => ({
        value: audience,
        label: labelForAudience(audience),
        disabled: availability[audience] === false,
        ...(locked && audience === value ? { locked: true } : {}),
        ...(optionDescribedBy?.[audience] !== undefined
          ? { describedBy: optionDescribedBy[audience] }
          : {}),
        ...(unavailableReasons?.[audience] !== undefined
          ? {
              unavailable: {
                ...unavailableReasons[audience],
                ...(dataTestId !== undefined
                  ? { testId: `${dataTestId}-${audience}-reason` }
                  : {}),
              },
            }
          : {}),
      }))}
      dataTestId={dataTestId}
    >
      {description !== undefined && description !== '' && (
        <p
          className={
            contentGap === undefined
              ? 'pt-2 text-xs fg-secondary'
              : 'text-xs fg-secondary'
          }
          data-testid={
            dataTestId === undefined ? undefined : `${dataTestId}-description`
          }
        >
          {description}
        </p>
      )}
      {upgradeHint !== undefined && upgradeHint !== '' && (
        <p
          className={
            contentGap === undefined
              ? 'pt-2 text-xs fg-secondary'
              : 'text-xs fg-secondary'
          }
          data-testid={
            dataTestId === undefined ? undefined : `${dataTestId}-upgrade-hint`
          }
        >
          {upgradeHint}
        </p>
      )}
      {hint}
    </ShareScopeSelector>
  );
}

export interface SharedTargetPickerProps<T> {
  searchValue: string;
  onSearchChange: (next: string) => void;
  placeholder: string;
  loadingLabel: string;
  emptyLabel: string;
  emptyContent?: ReactNode;
  loading: boolean;
  error: string | null;
  disabled: boolean;
  items: readonly T[];
  getKey: (item: T) => string;
  isSelected: (item: T) => boolean;
  onSelect: (item: T) => void;
  renderRow: (item: T) => ReactNode;
  getDescription?: (item: T) => string | undefined;
  getAvatarLabel?: (item: T) => string;
  targetSubject?: 'person' | 'group';
  dataTestId?: string;
  listLabel?: string;
}

export function SharedTargetPicker<T>({
  searchValue,
  onSearchChange,
  placeholder,
  loadingLabel,
  emptyLabel,
  emptyContent,
  loading,
  error,
  disabled,
  items,
  getKey,
  isSelected,
  onSelect,
  renderRow,
  getDescription,
  getAvatarLabel,
  targetSubject = 'person',
  dataTestId,
  listLabel,
}: SharedTargetPickerProps<T>): JSX.Element {
  const listRef = useRef<HTMLUListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const selectedIndex = items.findIndex(isSelected);
  const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const step =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? -1
          : 0;
    const radios = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ??
        [],
    );
    const current = radios.findIndex((radio) => radio === event.target);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? radios.length - 1
          : step === 0 || current === -1
            ? -1
            : (current + step + radios.length) % radios.length;
    const item = items[next];
    if (next === -1 || item === undefined) return;
    event.preventDefault();
    radios[next].focus();
    onSelect(item);
  };
  return (
    <Stack gap="inline" data-testid={dataTestId}>
      <SearchField
        ref={searchRef}
        value={searchValue}
        onValueChange={onSearchChange}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={disabled}
      />
      {loading && (
        <DelayedLoadingPlaceholder slowNote={loadingLabel}>
          <CenteredLoadingSpinner />
        </DelayedLoadingPlaceholder>
      )}
      <ErrorBanner
        errorSource="shared-target-picker"
        className=""
        error={error}
      />
      {!loading &&
        !error &&
        items.length === 0 &&
        (emptyContent ??
          (searchValue.trim() === '' ? (
            <p className="text-xs fg-secondary">{emptyLabel}</p>
          ) : (
            <SearchEmptyState
              title={emptyLabel}
              actionLabel="Clear search"
              onAction={() => {
                onSearchChange('');
                searchRef.current?.focus();
              }}
            />
          )))}
      {!loading && !error && items.length > 0 && (
        <OverlayScrollArea className="-mx-1 max-h-56" contentClassName="px-1">
          <ul
            ref={listRef}
            role="radiogroup"
            aria-label={listLabel}
            onKeyDown={onListKeyDown}
            className="grid grid-cols-1 content-start gap-0.5"
          >
            {items.map((item, index) => {
              const key = getKey(item);
              const selected = isSelected(item);
              const avatarLabel = getAvatarLabel?.(item);
              return (
                <li key={key} role="none">
                  <ListRow
                    size="lg"
                    focusInset
                    disabled={disabled}
                    selected={selected}
                    onClick={() => onSelect(item)}
                    role="radio"
                    aria-checked={selected}
                    tabIndex={
                      index === (selectedIndex === -1 ? 0 : selectedIndex)
                        ? 0
                        : -1
                    }
                    data-testid={
                      dataTestId === undefined
                        ? undefined
                        : `${dataTestId}-option-${key}`
                    }
                    description={getDescription?.(item) || undefined}
                    icon={
                      avatarLabel !== undefined ? (
                        <TargetAvatar
                          label={avatarLabel}
                          subject={targetSubject}
                        />
                      ) : undefined
                    }
                    trailing={
                      <SelectionIndicator
                        selected={selected}
                        disabled={disabled}
                      />
                    }
                  >
                    {renderRow(item)}
                  </ListRow>
                </li>
              );
            })}
          </ul>
        </OverlayScrollArea>
      )}
    </Stack>
  );
}

export type OrgTeamPickerKind = 'team' | 'organization';

export interface OrgTeamPickerCopy {
  readonly placeholder: string;
  readonly loading: string;
  readonly empty: string;
}

const ORG_TEAM_PICKER_COPY: Record<OrgTeamPickerKind, OrgTeamPickerCopy> = {
  team: {
    placeholder: 'Search teams',
    loading: 'Still loading teams…',
    empty: 'No teams found.',
  },
  organization: {
    placeholder: 'Search organizations',
    loading: 'Still loading organizations…',
    empty: 'No organizations found.',
  },
};

export interface OrgTeamPickerProps<T extends ShareTarget = ShareTarget> {
  kind: OrgTeamPickerKind;
  items: readonly T[];
  selectedId: string | null;
  onSelect: (target: T) => void;
  searchValue: string;
  onSearchChange: (next: string) => void;
  loading: boolean;
  error: string | null;
  disabled?: boolean;
  dataTestId?: string;
  copy?: Partial<OrgTeamPickerCopy>;
}

export function OrgTeamPicker<T extends ShareTarget = ShareTarget>({
  kind,
  items,
  selectedId,
  onSelect,
  searchValue,
  onSearchChange,
  loading,
  error,
  disabled = false,
  dataTestId,
  copy: copyOverrides,
}: OrgTeamPickerProps<T>): JSX.Element {
  const copy: OrgTeamPickerCopy = {
    ...ORG_TEAM_PICKER_COPY[kind],
    ...copyOverrides,
  };
  return (
    <SharedTargetPicker<T>
      searchValue={searchValue}
      onSearchChange={onSearchChange}
      placeholder={copy.placeholder}
      loadingLabel={copy.loading}
      emptyLabel={copy.empty}
      loading={loading}
      error={error}
      disabled={disabled}
      items={items}
      getKey={(item) => item.id}
      isSelected={(item) => item.id === selectedId}
      onSelect={onSelect}
      renderRow={(item) => <span className="font-medium">{item.name}</span>}
      getDescription={(item) => item.secondaryLabel}
      getAvatarLabel={(item) => item.name}
      targetSubject="group"
      dataTestId={dataTestId}
      listLabel={kind === 'team' ? 'Teams' : 'Organizations'}
    />
  );
}

function TargetAvatar({
  label,
  subject,
}: {
  label: string;
  subject: 'person' | 'group';
}): JSX.Element {
  return <DisplayAvatar name={label} subject={subject} />;
}

function SelectionIndicator({
  selected,
  disabled,
}: {
  selected: boolean;
  disabled: boolean;
}): JSX.Element {
  return (
    <span
      aria-hidden="true"
      data-selected={selected ? 'true' : 'false'}
      data-testid="shared-target-picker-selection-indicator"
      className="flex shrink-0"
    >
      <ChoiceMark kind="radio" checked={selected} disabled={disabled} />
    </span>
  );
}
