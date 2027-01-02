'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Button,
  ConfirmDialog,
  CopiedLabelSwap,
  CopyStatusRegion,
  DialogModal,
  Divider,
  FormField,
  Inline,
  SettingsSelect,
  Heading,
  InlineTextInput,
  LoadingSpinner,
  Menu,
  MenuItem,
  MenuItemIcon,
  Notice,
  NoticeButton,
  Popover,
  Sheet,
  ShareStateGlyph,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  PersonIcon,
  SettingsIcon,
  StopIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useIsPhone } from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { ShareNotify } from '../ShareDialogFrame';
import { useReviewBoundMessage } from '../useReviewBoundMessage';
import {
  sameShareAccess,
  shareAccessButtonState,
  shareAccessDescription,
  shareAccessKey,
  shareAccessLabel,
  shareAccessStatusLine,
  sharePanelPrimaryAction,
  SHARE_PANEL_COPY,
  widensShareAccess,
  type ShareAccess,
  type ShareAccessChoice,
  type ShareAccessDescriber,
  type ShareAccessOption,
} from './share-access';
import type {
  ShareAccessGate,
  ShareAccessOptionsState,
} from './useShareAccessOptions';
import {
  SHARE_PEOPLE_COPY,
  ShareInviteBox,
  SharePeopleError,
  SharePersonItem,
  useSharePeople,
  type SharePeopleAdapter,
  type SharePeopleCopy,
  type SharePeopleState,
} from './share-people';

const LINK_COPIED_MS = 2_000;

const COPY_ANNOUNCE_DELAY_MS = 100;

export interface SharePanelMenuItem {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
}

export interface SharePanelStopSharing {
  readonly body: string;
  readonly onStop: () => Promise<void>;
  readonly toast?: string;
}

export interface SharePanelPeople {
  readonly adapter: SharePeopleAdapter;
  readonly copy?: Partial<SharePeopleCopy>;
  readonly maxPerAdd?: number;
  readonly refreshKey?: unknown;
  readonly showAll?: boolean;
  readonly testIdPrefix?: string;
}

export interface SharePanelGateCopy {
  readonly message: string;
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

export interface SharePanelProps {
  readonly resourceNoun: string;
  readonly testIdPrefix: string;
  readonly title: string;
  readonly titleIcon?: ReactNode;
  readonly titleDescription?: string;
  readonly onTitleChange?: (title: string) => void;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
  readonly access: ShareAccess;
  readonly link: string | null;
  readonly linkless?: boolean;
  readonly owner?: { readonly name: string | null; readonly isYou: boolean };
  readonly people?: SharePanelPeople;
  readonly peopleOwnerOnly?: boolean;
  readonly options?: ShareAccessOptionsState;
  readonly gateCopy?: Partial<Record<ShareAccessGate, SharePanelGateCopy>>;
  readonly locked?: { readonly reason: string };
  readonly readOnly?: boolean;
  readonly blocked?: ReactNode;
  readonly accessDisabled?: { readonly reason: ReactNode };
  readonly accessPending?: boolean;
  readonly describeAccess?: ShareAccessDescriber;
  readonly accessMenuNote?: string;
  readonly publicConfirmNote?: string;
  readonly includes?: ReactNode;
  readonly maxWidth?: 'md' | 'lg';
  readonly notes?: ReactNode;
  readonly notice?: ReactNode;
  readonly onAccessPick?: () => void;
  readonly resendsShownAccess?: boolean;
  readonly onChangeAccess?: (
    next: ShareAccessChoice,
  ) => Promise<{ readonly link: string | null; readonly access?: ShareAccess }>;
  readonly stagedAccess?: boolean;
  readonly stopSharing?: SharePanelStopSharing;
  readonly menuItems?: readonly SharePanelMenuItem[];
  readonly copyText: (text: string) => Promise<boolean>;
  readonly openLink?: (url: string) => void;
  readonly notify?: ShareNotify;
  readonly resolveErrorMessage?: (error: unknown) => string;
  readonly reviewRevision?: string;
  readonly onClose: () => void;
}

function defaultErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : SHARE_PANEL_COPY.changeFailed;
}

export interface SharePanelRowProps {
  readonly icon: ReactNode;
  readonly name: string;
  readonly trailing?: string;
  readonly action?: ReactNode;
  readonly testId: string;
  readonly person?: boolean;
  readonly element?: 'li' | 'div';
}

export function SharePanelRow({
  icon,
  name,
  trailing,
  action,
  testId,
  person = false,
  element: Element = 'li',
}: SharePanelRowProps): JSX.Element {
  return (
    <Element className="flex min-h-8 items-center gap-3" data-testid={testId}>
      <span
        aria-hidden
        className="flex size-7 shrink-0 items-center justify-center fg-secondary"
      >
        {icon}
      </span>
      <span
        className={`${person ? REPLAY_BLOCK_CLASS : REPLAY_MASK_CLASS} min-w-0 flex-1 truncate text-s fg-primary`}
      >
        {name}
      </span>
      {trailing !== undefined && (
        <span className="shrink-0 text-xs fg-tertiary">{trailing}</span>
      )}
      {action}
    </Element>
  );
}

export const SHARE_PANEL_PEOPLE_SHOWN = 3;

export function collapsePeopleRows<T>(
  rows: readonly T[],
  max: number = SHARE_PANEL_PEOPLE_SHOWN,
): { readonly shown: readonly T[]; readonly more: number } {
  if (rows.length <= max + 1) return { shown: rows, more: 0 };
  return { shown: rows.slice(0, max), more: rows.length - max };
}

function withMemberCount(
  access: ShareAccess,
  options: ShareAccessOptionsState | undefined,
): ShareAccess {
  if (
    (access.kind !== 'team' && access.kind !== 'organization') ||
    access.target.memberCount !== undefined ||
    options?.status !== 'ready'
  )
    return access;
  const key = shareAccessKey(access);
  const loaded = options.options.find(
    (option) => shareAccessKey(option.access) === key,
  )?.access;
  if (
    loaded === undefined ||
    (loaded.kind !== 'team' && loaded.kind !== 'organization') ||
    loaded.target.memberCount === undefined
  )
    return access;
  return {
    ...access,
    target: { ...access.target, memberCount: loaded.target.memberCount },
  };
}

function audienceTrailing(access: ShareAccess): string | undefined {
  if (access.kind !== 'team' && access.kind !== 'organization')
    return undefined;
  if (access.target.memberCount !== undefined)
    return SHARE_PANEL_COPY.members(access.target.memberCount);
  return access.kind === 'team'
    ? SHARE_PANEL_COPY.teamRole
    : SHARE_PANEL_COPY.organizationRole;
}

function PeopleWithAccess({
  access,
  owner,
  ownerOnly,
  people,
  peopleCopy,
  peopleTestIdPrefix,
  showAll,
  testIdPrefix: p,
}: {
  readonly access: ShareAccess;
  readonly owner: SharePanelProps['owner'];
  readonly ownerOnly: boolean;
  readonly people: SharePeopleState | null;
  readonly peopleCopy: SharePeopleCopy;
  readonly peopleTestIdPrefix: string;
  readonly showAll: boolean;
  readonly testIdPrefix: string;
}): JSX.Element {
  const ownerName =
    owner === undefined
      ? null
      : owner.name === null
        ? owner.isYou
          ? SHARE_PANEL_COPY.youAlone
          : null
        : owner.isYou
          ? SHARE_PANEL_COPY.you(owner.name)
          : owner.name;
  const state = shareAccessButtonState(access);
  const [expanded, setExpanded] = useState(false);
  const trailing = audienceTrailing(access);
  const rows = [
    ...(ownerName === null
      ? []
      : [
          <SharePanelRow
            key="owner"
            icon={<PersonIcon size="sm" aria-hidden />}
            name={ownerName}
            trailing={SHARE_PANEL_COPY.owner}
            testId={`${p}-owner`}
            person
          />,
        ]),
    ...(access.kind === 'none' ||
    access.kind === 'private' ||
    access.kind === 'invited' ||
    ownerOnly
      ? []
      : [
          <SharePanelRow
            key="audience"
            icon={<ShareStateGlyph icon={state.icon} />}
            name={shareAccessLabel(access)}
            {...(trailing === undefined ? {} : { trailing })}
            testId={`${p}-audience`}
          />,
        ]),
    ...(people === null
      ? []
      : people.people.map((person) => (
          <SharePersonItem
            key={`person:${person.id}`}
            person={person}
            size="compact"
            copy={peopleCopy}
            disabled={people.submitting}
            onRemove={(id): void => void people.remove(id)}
            testIdPrefix={peopleTestIdPrefix}
          />
        ))),
  ];
  const collapsed =
    expanded || showAll ? { shown: rows, more: 0 } : collapsePeopleRows(rows);
  return (
    <section className="flex flex-col gap-1" aria-labelledby={`${p}-people`}>
      <Heading level={3} variant="label" id={`${p}-people`}>
        {SHARE_PANEL_COPY.peopleWithAccess}
      </Heading>
      <ul className="flex flex-col gap-1">
        {collapsed.shown}
        {collapsed.more > 0 && (
          <li className="flex min-h-8 items-center gap-3">
            <span aria-hidden className="size-7 shrink-0" />
            <Button
              type="button"
              variant="ghost"
              size="compact"
              data-testid={`${p}-people-more`}
              onClick={(): void => setExpanded(true)}
            >
              {SHARE_PANEL_COPY.morePeople(collapsed.more)}
            </Button>
          </li>
        )}
      </ul>
      {people?.loadFailed === true && (
        <Notice
          intent="neutral"
          data-testid={`${p}-people-load-failed`}
          actions={
            <NoticeButton onClick={(): void => void people.refresh()}>
              {SHARE_PANEL_COPY.tryAgain}
            </NoticeButton>
          }
        >
          {SHARE_PANEL_COPY.peopleLoadFailed}
        </Notice>
      )}
    </section>
  );
}

function OptionRow({
  option,
  selected,
  withPeople,
  testIdPrefix: p,
  onPick,
}: {
  readonly option: ShareAccessOption;
  readonly selected: boolean;
  readonly withPeople: boolean;
  readonly testIdPrefix: string;
  readonly onPick: (access: ShareAccessChoice) => void;
}): JSX.Element {
  const unavailable = option.unavailableReason !== undefined;
  const description =
    withPeople && option.access.kind === 'private'
      ? SHARE_PANEL_COPY.privateWithPeopleDescription
      : option.description;
  return (
    <MenuItem
      role="menuitemradio"
      aria-checked={selected}
      multiline
      disabled={unavailable}
      data-testid={`${p}-option-${shareAccessKey(option.access)}`}
      data-unavailable={unavailable ? 'true' : undefined}
      onClick={(): void => onPick(option.access)}
    >
      <MenuItemIcon>
        <ShareStateGlyph icon={shareAccessButtonState(option.access).icon} />
      </MenuItemIcon>
      <span className="min-w-0 flex-1">
        <span className={`${REPLAY_MASK_CLASS} block font-medium`}>
          {option.label}
        </span>
        <span className="block text-xs text-pretty fg-tertiary">
          {option.unavailableReason ?? description}
        </span>
      </span>
      <MenuItemIcon>
        {selected && <CheckIcon size="sm" aria-hidden />}
      </MenuItemIcon>
    </MenuItem>
  );
}

export function shareAccessPickerInteractive({
  readOnly,
  locked,
  disabled,
  options,
}: {
  readonly readOnly: boolean;
  readonly locked: SharePanelProps['locked'];
  readonly disabled: SharePanelProps['accessDisabled'];
  readonly options: ShareAccessOptionsState | undefined;
}): boolean {
  return (
    !readOnly &&
    locked === undefined &&
    disabled === undefined &&
    options?.status === 'ready'
  );
}

function GeneralAccess({
  access,
  options,
  locked,
  readOnly,
  applying,
  gateCopy,
  disabled,
  describe,
  menuNote,
  pendingHint,
  asField,
  withPeople,
  testIdPrefix: p,
  onPick,
}: {
  readonly access: ShareAccess;
  readonly options: ShareAccessOptionsState | undefined;
  readonly locked: SharePanelProps['locked'];
  readonly readOnly: boolean;
  readonly applying: boolean;
  readonly gateCopy: SharePanelProps['gateCopy'];
  readonly disabled: SharePanelProps['accessDisabled'];
  readonly describe: ShareAccessDescriber | undefined;
  readonly menuNote: string | undefined;
  readonly pendingHint?: string;
  readonly asField: boolean;
  readonly withPeople: boolean;
  readonly testIdPrefix: string;
  readonly onPick: (access: ShareAccessChoice) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const state = shareAccessButtonState(access, { withPeople });
  const interactive = shareAccessPickerInteractive({
    readOnly,
    locked,
    disabled,
    options,
  });
  const description =
    pendingHint !== undefined
      ? pendingHint
      : access.kind === 'none'
        ? asField
          ? 'Choose who can open the link.'
          : shareAccessDescription(access)
        : describe === undefined
          ? null
          : describe(access);

  if (asField && interactive && options?.status === 'ready') {
    const hint = menuNote ?? description;
    return (
      <FormField
        id={headingId}
        label={SHARE_PANEL_COPY.generalAccess}
        description={
          hint && (
            <span data-testid={`${p}-general-access-description`}>{hint}</span>
          )
        }
      >
        <SettingsSelect
          id={headingId}
          data-testid={`${p}-general-access`}
          value={access.kind === 'none' ? null : shareAccessKey(access)}
          placeholder={shareAccessLabel(access)}
          busy={applying}
          disabled={applying}
          replayPrivacy={{ maskClassName: REPLAY_MASK_CLASS }}
          options={options.options.map((option) => ({
            value: shareAccessKey(option.access),
            label: option.label,
            description: option.unavailableReason ?? option.description,
            disabled: option.unavailableReason !== undefined,
            preview: (
              <ShareStateGlyph
                icon={shareAccessButtonState(option.access).icon}
              />
            ),
            testId: `${p}-option-${shareAccessKey(option.access)}`,
          }))}
          onValueChange={(key) => {
            const option = options.options.find(
              (item) => shareAccessKey(item.access) === key,
            );
            if (option && option.unavailableReason === undefined && !applying)
              onPick(option.access);
          }}
        />
      </FormField>
    );
  }
  const glyph = (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center fg-secondary"
    >
      {applying ? (
        <LoadingSpinner sizePx={14} decorative />
      ) : (
        <ShareStateGlyph icon={state.icon} />
      )}
    </span>
  );

  const body = ((): ReactNode => {
    if (!readOnly && locked === undefined) {
      if (options === undefined || options.status === 'loading')
        return (
          <p className="text-xs fg-tertiary" data-testid={`${p}-loading`}>
            {SHARE_PANEL_COPY.loading}
          </p>
        );
      if (options.status === 'failed' && access.kind === 'none')
        return (
          <Notice
            intent="destructive"
            errorSource="share-panel-options"
            data-testid={`${p}-options-failed`}
            actions={
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={options.retry}
              >
                {SHARE_PANEL_COPY.tryAgain}
              </Button>
            }
          >
            {SHARE_PANEL_COPY.loadFailed}
          </Notice>
        );
      if (options.status === 'gate') {
        const copy = gateCopy?.[options.gate];
        return (
          <div className="flex flex-col items-start gap-2">
            <p
              className="text-s text-pretty fg-secondary"
              data-testid={`${p}-gate`}
            >
              {copy?.message}
            </p>
            {copy?.action !== undefined && (
              <Button
                type="button"
                variant="secondary"
                size="compact"
                onClick={copy.action.onClick}
                data-testid={`${p}-gate-action`}
              >
                {copy.action.label}
              </Button>
            )}
          </div>
        );
      }
    }
    return null;
  })();
  if (body !== null)
    return (
      <section className="flex flex-col gap-2" aria-labelledby={headingId}>
        <Heading level={3} variant="label" id={headingId}>
          {SHARE_PANEL_COPY.generalAccess}
        </Heading>
        {body}
      </section>
    );
  const optionsFailed =
    !readOnly && locked === undefined && options?.status === 'failed'
      ? options
      : null;

  return (
    <section className="flex flex-col gap-2" aria-labelledby={headingId}>
      <Heading level={3} variant="label" id={headingId}>
        {SHARE_PANEL_COPY.generalAccess}
      </Heading>
      <div className="flex items-start gap-3">
        {glyph}
        <div className="flex min-w-0 flex-1 flex-col items-start">
          {interactive ? (
            <Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="compact"
              touchArea="contained"
              aria-haspopup="menu"
              aria-expanded={open}
              aria-busy={applying || undefined}
              aria-disabled={applying || undefined}
              {...(description === null
                ? {}
                : { 'aria-describedby': `${headingId}-description` })}
              data-testid={`${p}-general-access`}
              data-access={shareAccessKey(access)}
              onClick={(): void => {
                if (!applying) setOpen((value) => !value);
              }}
            >
              <span className={REPLAY_MASK_CLASS}>
                {shareAccessLabel(access)}
              </span>
              <ChevronDownIcon size="sm" aria-hidden className="fg-tertiary" />
            </Button>
          ) : (
            <p
              className={`${REPLAY_MASK_CLASS} text-s font-medium fg-primary`}
              data-testid={`${p}-general-access`}
              data-access={shareAccessKey(access)}
              data-disabled={disabled === undefined ? undefined : 'true'}
            >
              {shareAccessLabel(access)}
            </p>
          )}
          {description !== null && (
            <p
              id={`${headingId}-description`}
              className={`text-xs text-pretty fg-tertiary ${interactive ? 'px-3' : ''}`}
              data-testid={`${p}-general-access-description`}
            >
              {description}
            </p>
          )}
          {locked !== undefined && (
            <p
              className="text-xs text-pretty fg-tertiary"
              data-testid={`${p}-locked`}
            >
              {locked.reason}
            </p>
          )}
        </div>
      </div>
      {optionsFailed !== null && (
        <Notice
          intent="neutral"
          className="w-full"
          data-testid={`${p}-options-offline`}
          actions={
            <NoticeButton onClick={optionsFailed.retry}>
              {SHARE_PANEL_COPY.tryAgain}
            </NoticeButton>
          }
        >
          {SHARE_PANEL_COPY.loadFailedShared}
        </Notice>
      )}
      {disabled !== undefined && !readOnly && optionsFailed === null && (
        <div
          className="pl-10 text-xs text-pretty fg-secondary"
          data-testid={`${p}-access-disabled`}
        >
          {disabled.reason}
        </div>
      )}
      {interactive && options?.status === 'ready' && (
        <Menu
          open={open}
          onOpenChange={setOpen}
          anchorRef={triggerRef}
          placement="bottom-left"
          interaction="menu"
          aria-label={SHARE_PANEL_COPY.generalAccess}
          {...(menuNote === undefined
            ? {}
            : { 'aria-describedby': `${headingId}-menu-note` })}
          data-testid={`${p}-general-access-menu`}
          className="w-80"
        >
          {options.options.map((option) => (
            <OptionRow
              key={shareAccessKey(option.access)}
              option={option}
              selected={sameShareAccess(option.access, access)}
              withPeople={withPeople}
              testIdPrefix={p}
              onPick={(next): void => {
                setOpen(false);
                onPick(next);
              }}
            />
          ))}
          {menuNote !== undefined && (
            <p
              id={`${headingId}-menu-note`}
              aria-hidden
              className="px-3 pt-2 pb-1 text-xs text-pretty fg-tertiary"
              data-testid={`${p}-general-access-note`}
            >
              {menuNote}
            </p>
          )}
        </Menu>
      )}
    </section>
  );
}

export function SharePanel({
  resourceNoun,
  testIdPrefix: p,
  title,
  titleIcon,
  titleDescription,
  onTitleChange,
  anchorRef,
  ownerDocument,
  access,
  link,
  linkless = false,
  owner,
  people,
  peopleOwnerOnly = false,
  options,
  gateCopy,
  locked,
  readOnly = false,
  blocked,
  accessDisabled,
  accessPending = false,
  describeAccess,
  accessMenuNote,
  publicConfirmNote,
  includes,
  maxWidth = 'md',
  notes,
  notice,
  onChangeAccess,
  onAccessPick,
  resendsShownAccess = false,
  stagedAccess = false,
  stopSharing,
  menuItems = [],
  copyText,
  openLink,
  notify,
  resolveErrorMessage = defaultErrorMessage,
  reviewRevision,
  onClose,
}: SharePanelProps): JSX.Element {
  const narrow = useIsPhone();
  const titleId = useId();
  const gearRef = useRef<HTMLButtonElement>(null);
  const [gearOpen, setGearOpen] = useState(false);
  const [applying, setApplying] = useState<ShareAccessChoice | null>(null);
  const panelError = useReviewBoundMessage(reviewRevision);
  const { message: error, set: setError } = panelError;
  const [publicConfirm, setPublicConfirm] = useState<{
    readonly reviewRevision: string | undefined;
  } | null>(null);
  const reviewRevisionRef = useRef(reviewRevision);
  reviewRevisionRef.current = reviewRevision;
  const confirmingPublic =
    publicConfirm !== null && publicConfirm.reviewRevision === reviewRevision;
  const publicFailure = useReviewBoundMessage(reviewRevision);
  const { message: publicError, set: setPublicError } = publicFailure;
  useEffect(() => {
    if (
      publicConfirm === null ||
      publicConfirm.reviewRevision === reviewRevision
    )
      return;
    setPublicConfirm(null);
    if (publicFailure.unbound) setError(publicError);
    setPublicError(null);
  }, [
    publicConfirm,
    publicError,
    publicFailure.unbound,
    reviewRevision,
    setError,
    setPublicError,
  ]);
  const [stopConfirm, setStopConfirm] = useState<{
    readonly reviewRevision: string | undefined;
  } | null>(null);
  const confirmingStop =
    stopConfirm !== null && stopConfirm.reviewRevision === reviewRevision;
  const [stopping, setStopping] = useState(false);
  const stopFailure = useReviewBoundMessage(reviewRevision);
  const { message: stopError, set: setStopError } = stopFailure;
  useEffect(() => {
    if (stopConfirm === null || stopConfirm.reviewRevision === reviewRevision)
      return;
    setStopConfirm(null);
    if (stopFailure.unbound) setError(stopError);
    setStopError(null);
  }, [
    reviewRevision,
    setError,
    setStopError,
    stopConfirm,
    stopError,
    stopFailure.unbound,
  ]);
  const [copied, setCopied] = useState(false);
  const [copyCount, setCopyCount] = useState(0);
  const [announced, setAnnounced] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), LINK_COPIED_MS);
    return (): void => clearTimeout(timer);
  }, [copied, copyCount]);
  useEffect(() => {
    setAnnounced(false);
    if (!copied) return undefined;
    const timer = setTimeout(() => setAnnounced(true), COPY_ANNOUNCE_DELAY_MS);
    return (): void => clearTimeout(timer);
  }, [copied, copyCount]);

  const peopleCopy = useMemo(
    (): SharePeopleCopy => ({ ...SHARE_PEOPLE_COPY, ...people?.copy }),
    [people?.copy],
  );
  const peopleState = useSharePeople(
    people === undefined || readOnly ? null : people.adapter,
    {
      ...(people?.maxPerAdd === undefined
        ? {}
        : { maxPerAdd: people.maxPerAdd }),
      ...(people?.refreshKey === undefined
        ? {}
        : { refreshKey: people.refreshKey }),
      copy: peopleCopy,
    },
  );
  const peopleTestIdPrefix = people?.testIdPrefix ?? `${p}-people`;
  const showPeople = people !== undefined && !readOnly;
  const withPeople = showPeople && peopleState.people.length > 0;

  const busy = applying !== null || stopping || accessPending;
  const shared = access.kind !== 'none';
  const shownLink = shared && !linkless ? link : null;

  const staging = stagedAccess && !readOnly;
  const stagedDialog =
    staging &&
    !narrow &&
    anchorRef === undefined &&
    onTitleChange === undefined;
  const [stagedPick, setStagedPick] = useState<{
    readonly access: ShareAccessChoice;
    readonly reviewRevision: string | undefined;
  } | null>(null);
  const pickerInteractive = shareAccessPickerInteractive({
    readOnly,
    locked,
    disabled: accessDisabled,
    options,
  });
  const staged =
    staging &&
    stagedPick !== null &&
    stagedPick.reviewRevision === reviewRevision &&
    pickerInteractive &&
    blocked === undefined &&
    !sameShareAccess(stagedPick.access, access)
      ? stagedPick.access
      : null;
  const primary = staging
    ? sharePanelPrimaryAction({
        access,
        staged,
        canApply:
          !busy &&
          pickerInteractive &&
          blocked === undefined &&
          onChangeAccess !== undefined,
        canStop: stopSharing !== undefined,
        busy,
      })
    : null;

  const copyLink = useCallback(
    async (url: string): Promise<void> => {
      const ok = await copyText(url).catch(() => false);
      if (!ok || !mounted.current) return;
      setCopied(true);
      setCopyCount((count) => count + 1);
    },
    [copyText],
  );

  const apply = useCallback(
    async (next: ShareAccessChoice): Promise<boolean> => {
      if (onChangeAccess === undefined || accessPending) return false;
      const before = access;
      const reviewed = reviewRevisionRef.current;
      setApplying(next);
      setError(null);
      try {
        const result = await onChangeAccess(next);
        if (mounted.current) setStagedPick(null);
        if (
          !linkless &&
          widensShareAccess(before, result.access ?? next) &&
          result.link !== null &&
          mounted.current
        )
          await copyLink(result.link);
        return true;
      } catch (failure) {
        if (!mounted.current) return false;
        const message = resolveErrorMessage(failure);
        if (next.kind === 'public' && reviewRevisionRef.current === reviewed)
          setPublicError(message);
        else setError(message);
        return false;
      } finally {
        if (mounted.current) setApplying(null);
      }
    },
    [
      access,
      accessPending,
      copyLink,
      linkless,
      onChangeAccess,
      resolveErrorMessage,
      setError,
      setPublicError,
    ],
  );

  const pick = (next: ShareAccessChoice): void => {
    if (busy) return;
    if (staging) {
      setStagedPick(
        sameShareAccess(next, access)
          ? null
          : { access: next, reviewRevision: reviewRevisionRef.current },
      );
      return;
    }
    if (!resendsShownAccess && sameShareAccess(next, access)) return;
    onAccessPick?.();
    if (next.kind === 'public') {
      setPublicError(null);
      setPublicConfirm({ reviewRevision: reviewRevisionRef.current });
      return;
    }
    void apply(next);
  };

  const openStopConfirm = (): void => {
    setStopError(null);
    setStopConfirm({ reviewRevision: reviewRevisionRef.current });
  };

  const pressPrimary = (): void => {
    if (primary === null || !primary.enabled) return;
    if (primary.kind === 'stop') {
      openStopConfirm();
      return;
    }
    if (staged === null) return;
    onAccessPick?.();
    if (staged.kind === 'public') {
      setPublicError(null);
      setPublicConfirm({ reviewRevision: reviewRevisionRef.current });
      return;
    }
    void apply(staged);
  };

  const directStop =
    stopSharing !== undefined &&
    !readOnly &&
    !staging &&
    menuItems.length === 0;
  const gearItems: ActionMenuItem[] = [
    ...menuItems.map((item): ActionMenuItem => ({
      key: item.key,
      label: item.label,
      icon: item.icon,
      ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
      ...(item.testId === undefined ? {} : { testId: item.testId }),
      onSelect: item.onSelect,
    })),
    ...(stopSharing !== undefined && !readOnly && !staging && !directStop
      ? [
          {
            key: 'stop-sharing',
            label: SHARE_PANEL_COPY.stopSharing,
            icon: <StopIcon />,
            tone: 'destructive' as const,
            separatorBefore: menuItems.length > 0,
            testId: `${p}-stop-sharing`,
            onSelect: openStopConfirm,
          },
        ]
      : []),
  ];

  const settings =
    gearItems.length > 0 ? (
      <>
        <Button
          ref={gearRef}
          type="button"
          variant="ghost"
          size="compact"
          iconOnly
          aria-label={SHARE_PANEL_COPY.settings}
          aria-haspopup="menu"
          aria-expanded={gearOpen}
          disabled={busy}
          data-testid={`${p}-settings`}
          onClick={(): void => setGearOpen((value) => !value)}
        >
          <SettingsIcon size="sm" aria-hidden />
        </Button>
        <Menu
          open={gearOpen}
          onOpenChange={setGearOpen}
          anchorRef={gearRef}
          placement="bottom-right"
          interaction="menu"
          aria-label={SHARE_PANEL_COPY.settings}
          data-testid={`${p}-settings-menu`}
        >
          <ActionMenuRowStyle>
            <ActionMenuItems
              items={gearItems}
              onSelect={(item): void => {
                setGearOpen(false);
                item.onSelect?.();
              }}
            />
          </ActionMenuRowStyle>
        </Menu>
      </>
    ) : null;
  const header = (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        {onTitleChange !== undefined && !readOnly ? (
          <InlineTextInput
            id={titleId}
            value={title}
            onCommit={(next): void => {
              const trimmed = next.trim();
              if (trimmed !== '') onTitleChange(trimmed);
            }}
            aria-label={SHARE_PANEL_COPY.title}
            className="w-full"
            data-testid={`${p}-title-input`}
          />
        ) : (
          <div className="flex min-w-0 items-center gap-3">
            {titleIcon === undefined ? null : (
              <span aria-hidden className="flex shrink-0">
                {titleIcon}
              </span>
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              <Heading
                level={2}
                variant="section"
                truncate
                id={titleId}
                data-testid={`${p}-title`}
              >
                <span className={REPLAY_MASK_CLASS}>{title}</span>
              </Heading>
              {titleDescription === undefined ||
              titleDescription.trim() === '' ? null : (
                <p
                  className={`${REPLAY_MASK_CLASS} truncate text-xs fg-tertiary`}
                  data-testid={`${p}-title-description`}
                >
                  {titleDescription}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
      {settings}
      {(narrow || anchorRef === undefined) && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          iconOnly
          aria-label={SHARE_PANEL_COPY.close}
          disabled={busy}
          data-testid={`${p}-close`}
          onClick={onClose}
        >
          <CloseIcon size="sm" aria-hidden />
        </Button>
      )}
    </div>
  );

  const statusLine = shared
    ? shareAccessStatusLine(access, { withPeople, linkless })
    : readOnly
      ? SHARE_PANEL_COPY.notShared
      : '';

  const copyLinkButton = (
    <Button
      type="button"
      variant="secondary"
      size="compact"
      disabled={shownLink === null}
      data-testid={`${p}-copy-link`}
      data-copied={copied ? 'true' : undefined}
      onClick={(): void => {
        if (shownLink !== null) void copyLink(shownLink);
      }}
    >
      {copied ? (
        <CheckIcon size="sm" aria-hidden />
      ) : (
        <CopyIcon size="sm" aria-hidden />
      )}
      <CopiedLabelSwap
        label={SHARE_PANEL_COPY.copyLink}
        copiedLabel={SHARE_PANEL_COPY.copied}
        copied={copied}
      />
    </Button>
  );
  const copyStatus = (
    <CopyStatusRegion
      announcement={
        copied && announced ? SHARE_PANEL_COPY.linkCopiedAnnouncement : ''
      }
      dataTestId={`${p}-copy-status`}
    />
  );

  const footer = staging ? (
    <div className="flex w-full flex-col gap-3" data-testid={`${p}-footer`}>
      {!stagedDialog && <Divider />}
      <Inline justify="end" wrap>
        {primary?.kind === 'stop' && (
          <Button
            type="button"
            variant="ghost-destructive"
            size="compact"
            disabled={!primary.enabled}
            data-testid={`${p}-primary`}
            data-action="stop"
            onClick={pressPrimary}
          >
            {SHARE_PANEL_COPY.stopSharing}
          </Button>
        )}
        {copyStatus}
        {primary?.kind === 'stop' && <span className="flex-1" />}
        {stagedDialog && primary?.kind === 'share' && (
          <Button
            type="button"
            size="compact"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
        )}
        {shared && !linkless && copyLinkButton}
        {primary?.kind === 'share' && (
          <Button
            type="button"
            variant="primary"
            size="compact"
            disabled={!primary.enabled && applying === null}
            loading={applying !== null}
            loadingSpinnerOnly
            loadingLabel={SHARE_PANEL_COPY.sharing}
            data-testid={`${p}-primary`}
            data-action="share"
            onClick={pressPrimary}
          >
            {SHARE_PANEL_COPY.shareLabel}
          </Button>
        )}
      </Inline>
    </div>
  ) : (
    <div className="flex flex-col gap-3" data-testid={`${p}-footer`}>
      <Divider />
      {directStop && (
        <p
          role="status"
          className="text-xs text-pretty fg-secondary"
          data-testid={`${p}-status`}
        >
          {statusLine}
        </p>
      )}
      <div className="relative flex items-center gap-2">
        {directStop ? (
          <>
            <Button
              type="button"
              variant="ghost-destructive"
              size="compact"
              disabled={busy}
              data-testid={`${p}-stop-sharing`}
              onClick={openStopConfirm}
            >
              {SHARE_PANEL_COPY.stopSharing}
            </Button>
            <span className="flex-1" />
          </>
        ) : (
          <p
            role="status"
            className="min-w-0 flex-1 text-xs text-pretty fg-secondary"
            data-testid={`${p}-status`}
          >
            {statusLine}
          </p>
        )}
        {copyStatus}
        {!linkless && shownLink !== null && openLink !== undefined && (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            data-testid={`${p}-open`}
            onClick={(): void => openLink(shownLink)}
          >
            {SHARE_PANEL_COPY.open}
          </Button>
        )}
        {!linkless && copyLinkButton}
      </div>
    </div>
  );

  const content = (
    <div
      className="flex w-full flex-col gap-4"
      data-testid={`${p}-panel`}
      data-access={shareAccessKey(access)}
      data-staged={staged === null ? undefined : shareAccessKey(staged)}
      data-read-only={readOnly ? 'true' : undefined}
    >
      {!stagedDialog && header}
      {notes}
      {showPeople && (
        <ShareInviteBox
          state={peopleState}
          copy={peopleCopy}
          {...(people.maxPerAdd === undefined
            ? {}
            : { maxPerAdd: people.maxPerAdd })}
          testIdPrefix={peopleTestIdPrefix}
        />
      )}
      {(!stagedDialog || shared || showPeople) && (
        <PeopleWithAccess
          access={withMemberCount(access, options)}
          owner={owner}
          ownerOnly={peopleOwnerOnly}
          people={showPeople ? peopleState : null}
          peopleCopy={peopleCopy}
          peopleTestIdPrefix={peopleTestIdPrefix}
          showAll={people?.showAll === true}
          testIdPrefix={p}
        />
      )}
      {showPeople && (
        <SharePeopleError
          state={peopleState}
          errorSource="share-panel-people"
        />
      )}
      {blocked !== undefined ? (
        <section
          className="flex flex-col gap-2"
          aria-labelledby={`${p}-blocked-heading`}
          data-testid={`${p}-general-access-blocked`}
        >
          <Heading level={3} variant="label" id={`${p}-blocked-heading`}>
            {SHARE_PANEL_COPY.generalAccess}
          </Heading>
          {blocked}
        </section>
      ) : (
        <GeneralAccess
          asField={stagedDialog}
          access={applying ?? staged ?? access}
          options={options}
          locked={locked}
          readOnly={readOnly}
          applying={applying !== null || accessPending}
          gateCopy={gateCopy}
          disabled={accessDisabled}
          describe={describeAccess}
          menuNote={accessMenuNote}
          withPeople={withPeople}
          {...(staged === null || applying !== null
            ? {}
            : { pendingHint: SHARE_PANEL_COPY.stagedHint })}
          testIdPrefix={p}
          onPick={pick}
        />
      )}
      {includes}
      {readOnly && (
        <p className="text-xs text-pretty fg-tertiary">
          {SHARE_PANEL_COPY.readOnlyHint(resourceNoun)}
        </p>
      )}
      {error !== null && (
        <Notice
          intent="destructive"
          errorSource="share-panel"
          data-testid={`${p}-error`}
        >
          {error}
        </Notice>
      )}
      {notice}
      {!stagedDialog && footer}
      {confirmingPublic && (
        <ConfirmDialog
          title={SHARE_PANEL_COPY.publicConfirmTitle}
          message={
            publicConfirmNote === undefined
              ? SHARE_PANEL_COPY.publicConfirmBody(resourceNoun)
              : `${SHARE_PANEL_COPY.publicConfirmBody(resourceNoun)} ${publicConfirmNote}`
          }
          confirmLabel={SHARE_PANEL_COPY.publicConfirmAction}
          busyLabel={SHARE_PANEL_COPY.publicConfirmBusy}
          busy={applying?.kind === 'public'}
          errorMessage={publicError}
          errorSource="share-panel-public"
          focusCancel
          onConfirm={(): void => {
            if (publicConfirm?.reviewRevision !== reviewRevisionRef.current) {
              setPublicConfirm(null);
              return;
            }
            void apply({ kind: 'public' }).then((ok) => {
              if (ok && mounted.current) setPublicConfirm(null);
            });
          }}
          onCancel={(): void => {
            if (applying !== null) return;
            setPublicConfirm(null);
          }}
          dataTestId={`${p}-public-confirm`}
          confirmTestId={`${p}-public-confirm-action`}
          {...(ownerDocument === undefined ? {} : { ownerDocument })}
        />
      )}
      {confirmingStop && stopSharing !== undefined && (
        <ConfirmDialog
          title={
            <>
              {SHARE_PANEL_COPY.stopSharingTitle.before}
              <span className={REPLAY_MASK_CLASS}>{title}</span>
              {SHARE_PANEL_COPY.stopSharingTitle.after}
            </>
          }
          message={stopSharing.body}
          confirmLabel={SHARE_PANEL_COPY.stopSharing}
          busyLabel={SHARE_PANEL_COPY.stopSharingBusy}
          busy={stopping}
          destructive
          errorMessage={stopError}
          errorSource="share-panel-stop"
          onConfirm={(): void => {
            if (stopping) return;
            const reviewed = stopConfirm?.reviewRevision;
            if (reviewed !== reviewRevisionRef.current) {
              setStopConfirm(null);
              return;
            }
            setStopping(true);
            setStopError(null);
            stopSharing
              .onStop()
              .then(() => {
                if (mounted.current) setStopConfirm(null);
                notify?.({
                  tone: 'success',
                  message:
                    stopSharing.toast ?? SHARE_PANEL_COPY.stopSharingToast,
                });
                onClose();
              })
              .catch((failure: unknown) => {
                if (!mounted.current) return;
                const message = resolveErrorMessage(failure);
                if (reviewRevisionRef.current === reviewed)
                  setStopError(message);
                else setError(message);
              })
              .finally(() => {
                if (mounted.current) setStopping(false);
              });
          }}
          onCancel={(): void => {
            if (stopping) return;
            setStopConfirm(null);
          }}
          dataTestId={`${p}-stop-confirm`}
          confirmTestId={`${p}-stop-confirm-action`}
          {...(ownerDocument === undefined ? {} : { ownerDocument })}
        />
      )}
    </div>
  );

  const confirming = confirmingPublic || confirmingStop;
  const dismiss = (): void => {
    if (busy || confirming) return;
    onClose();
  };

  if (narrow)
    return (
      <Sheet
        side="right"
        open
        onClose={dismiss}
        ariaLabel={SHARE_PANEL_COPY.sheetLabel(resourceNoun)}
        closeOnBackdrop={!busy && !confirming}
        dataTestId={`${p}-sheet`}
      >
        <div className="flex h-full flex-col overflow-y-auto p-4">
          {content}
        </div>
      </Sheet>
    );

  if (anchorRef !== undefined)
    return (
      <Popover
        open
        onOpenChange={(open): void => {
          if (!open) dismiss();
        }}
        anchorRef={anchorRef}
        placement="bottom-right"
        width="content"
        aria-labelledby={titleId}
        closeOnOutsidePress={!busy && !confirming}
        data-testid={`${p}-popover`}
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
      >
        <div className="w-96 max-w-full">{content}</div>
      </Popover>
    );

  if (stagedDialog) {
    const gate =
      !shared &&
      !busy &&
      !confirming &&
      !error &&
      !notes &&
      !blocked &&
      options?.status === 'gate'
        ? gateCopy?.[options.gate]
        : undefined;
    return (
      <DialogModal
        title={
          <Inline as="span" className="min-w-0">
            {titleIcon}
            <span className="min-w-0 truncate">
              {SHARE_PANEL_COPY.shareLabel}{' '}
              <span className={REPLAY_MASK_CLASS} data-testid={`${p}-title`}>
                {title}
              </span>
            </span>
          </Inline>
        }
        subtitle={
          titleDescription?.trim() && (
            <span
              className={`${REPLAY_MASK_CLASS} wrap-anywhere`}
              data-testid={`${p}-title-description`}
            >
              {titleDescription}
            </span>
          )
        }
        topRightActions={settings}
        onClose={dismiss}
        maxWidth={gate ? 'sm' : 'md'}
        motion="stack-base"
        closeButtonDisabled={busy}
        closeOnBackdrop={!busy && !confirming}
        initialFocus="dialog"
        dataTestId={`${p}-dialog`}
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
        footer={
          gate
            ? gate.action && (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="compact"
                    onClick={dismiss}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="compact"
                    variant="primary"
                    onClick={gate.action.onClick}
                    data-testid={`${p}-gate-action`}
                  >
                    {gate.action.label}
                  </Button>
                </>
              )
            : footer
        }
      >
        {gate ? (
          <p
            className="text-s text-pretty fg-secondary"
            data-testid={`${p}-gate`}
          >
            {gate.message}
          </p>
        ) : (
          content
        )}
      </DialogModal>
    );
  }

  return (
    <DialogModal
      header="content"
      titleId={titleId}
      onClose={dismiss}
      maxWidth={maxWidth}
      closeOnBackdrop={!busy && !confirming}
      dataTestId={`${p}-dialog`}
      trapFocus
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    >
      <div className="px-5 py-4">{content}</div>
    </DialogModal>
  );
}
