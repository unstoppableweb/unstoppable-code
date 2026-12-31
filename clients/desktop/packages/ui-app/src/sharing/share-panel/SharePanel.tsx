'use client';

import {
  useCallback,
  useEffect,
  useId,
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

/**
 * How long Copy link reads Copied after a copy (CAN-8222). The status line
 * keeps showing the access the whole time.
 */
const LINK_COPIED_MS = 2_000;

/** How long after a copy the hidden status region is refilled. */
const COPY_ANNOUNCE_DELAY_MS = 100;

/** A resource action in the ⚙ menu, above Stop sharing. */
export interface SharePanelMenuItem {
  readonly key: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
}

/** Stop sharing, in the ⚙ menu, behind its confirmation. */
export interface SharePanelStopSharing {
  /** What stops and what stays, e.g. "Your file stays as it is." */
  readonly body: string;
  readonly onStop: () => Promise<void>;
  /** Success toast; the panel closes. */
  readonly toast?: string;
}

/** What an account gate says, and the step that clears it. */
export interface SharePanelGateCopy {
  readonly message: string;
  readonly action?: { readonly label: string; readonly onClick: () => void };
}

export interface SharePanelProps {
  /** Lower-case noun ("artifact", "plan", "session"). */
  readonly resourceNoun: string;
  /** Test-id prefix; the panel is `${prefix}-panel`. */
  readonly testIdPrefix: string;
  readonly title: string;
  /** The resource's own icon, before the title. */
  readonly titleIcon?: ReactNode;
  /** One muted line under the title, e.g. the resource's description. */
  readonly titleDescription?: string;
  /** Lets the person rename the resource before it is first shared. */
  readonly onTitleChange?: (title: string) => void;
  /**
   * The Share button the panel opens from. With it the panel is a popover
   * on that button; without it (opened from a menu) it is a small dialog.
   * Narrow windows always get a sheet.
   */
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly ownerDocument?: Document;
  readonly access: ShareAccess;
  /** The resource's link, or null while it has none to give. */
  readonly link: string | null;
  /** The owner row in People with access. */
  readonly owner?: { readonly name: string | null; readonly isYou: boolean };
  /** General access rows; ignored in read-only mode. */
  readonly options?: ShareAccessOptionsState;
  /** Copy for an account that can't share at all. */
  readonly gateCopy?: Partial<Record<ShareAccessGate, SharePanelGateCopy>>;
  /** The audience is fixed once shared; the reason shows under it. */
  readonly locked?: { readonly reason: string };
  /**
   * For people who can't change access: who has access and Copy link only.
   * The shared artifact viewer header uses it too (CAN-8229).
   */
  readonly readOnly?: boolean;
  /** Replaces General access when the resource itself can't be shared. */
  readonly blocked?: ReactNode;
  /**
   * General access stays visible but can't change until the resource's
   * contents are valid; the reason (and its fix) shows right under it.
   */
  readonly accessDisabled?: { readonly reason: ReactNode };
  readonly accessPending?: boolean;
  /**
   * The resource's own line under each audience, e.g. where people find it
   * (CAN-8228). With it the line also shows once shared.
   */
  readonly describeAccess?: ShareAccessDescriber;
  /**
   * What picking an audience does, at the foot of the General access menu,
   * e.g. that it applies right away. Not a menu item: the menu is described
   * by it, so a screen reader reads it with the options.
   */
  readonly accessMenuNote?: string;
  /** Added to the public confirmation, e.g. that it also publishes edits. */
  readonly publicConfirmNote?: string;
  /** What the resource carries with it, under General access. */
  readonly includes?: ReactNode;
  /** Dialog width when the panel opens from a menu; `lg` fits a package. */
  readonly maxWidth?: 'md' | 'lg';
  /** Resource notes above People with access. */
  readonly notes?: ReactNode;
  /** A notice above the footer, e.g. a failed sync and its retry. */
  readonly notice?: ReactNode;
  readonly onAccessPick?: () => void;
  /**
   * Applies an access at once and resolves the link it gives. A rejection
   * keeps the current access and shows the error. Public asks first.
   */
  readonly onChangeAccess?: (
    next: ShareAccessChoice,
  ) => Promise<{ readonly link: string | null; readonly access?: ShareAccess }>;
  /**
   * CAN-10035: a pick only stages the access. One primary button in the
   * footer applies it (Share) or, with nothing staged, stops the share
   * (Stop sharing); Copy link sits on the left. No status line, Open or
   * Stop sharing in the ⚙ menu. Off: a pick applies at once.
   */
  readonly stagedAccess?: boolean;
  readonly stopSharing?: SharePanelStopSharing;
  readonly menuItems?: readonly SharePanelMenuItem[];
  readonly copyText: (text: string) => Promise<boolean>;
  /** Opens the link outside the app; without it there is no Open. */
  readonly openLink?: (url: string) => void;
  readonly notify?: ShareNotify;
  readonly resolveErrorMessage?: (error: unknown) => string;
  /**
   * What the person is reviewing (e.g. a preview's content hash, the
   * shared copy's revision and the share's id). The public and Stop sharing
   * confirmations are bound to the value they opened with: when this
   * changes, they close and the panel shows the refreshed review and the
   * error, and only a new confirmation goes ahead. Absent: never changes.
   */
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
  /** A control at the row's end, e.g. Preview. */
  readonly action?: ReactNode;
  readonly testId: string;
  /** A person's name: blocked from session replay, not just masked. */
  readonly person?: boolean;
  /** `div` for a row outside a list. */
  readonly element?: 'li' | 'div';
}

/**
 * One row of the share panel: a 28px icon column, the name and a muted
 * trailing note. People with access and a host's own rows (a Bot's
 * Instructions) share it, so every row reads on one grid.
 */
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

/** People rows shown before "+N more". */
export const SHARE_PANEL_PEOPLE_SHOWN = 3;

/**
 * The first rows of a people list and how many more it holds: a long list
 * shows a few rows and "+N more", never every row stacked (CAN-10029).
 */
export function collapsePeopleRows<T>(
  rows: readonly T[],
  max: number = SHARE_PANEL_PEOPLE_SHOWN,
): { readonly shown: readonly T[]; readonly more: number } {
  // "+1 more" in place of one row saves nothing: show that row.
  if (rows.length <= max + 1) return { shown: rows, more: 0 };
  return { shown: rows.slice(0, max), more: rows.length - max };
}

/**
 * The access with its member count from the loaded General access rows, when
 * the resource's own record doesn't carry one.
 */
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
  testIdPrefix: p,
}: {
  readonly access: ShareAccess;
  readonly owner: SharePanelProps['owner'];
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
    ...(access.kind === 'none'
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
  ];
  const collapsed = expanded
    ? { shown: rows, more: 0 }
    : collapsePeopleRows(rows);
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
    </section>
  );
}

function OptionRow({
  option,
  selected,
  testIdPrefix: p,
  onPick,
}: {
  readonly option: ShareAccessOption;
  readonly selected: boolean;
  readonly testIdPrefix: string;
  readonly onPick: (access: ShareAccessChoice) => void;
}): JSX.Element {
  const unavailable = option.unavailableReason !== undefined;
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
          {option.unavailableReason ?? option.description}
        </span>
      </span>
      <MenuItemIcon>
        {selected && <CheckIcon size="sm" aria-hidden />}
      </MenuItemIcon>
    </MenuItem>
  );
}

/**
 * Whether General access can be picked from. The one predicate for the
 * picker and for the staged Share button (CAN-10035 rule S4).
 */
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
  /** Replaces the hint while a staged pick waits for Share. */
  readonly pendingHint?: string;
  readonly testIdPrefix: string;
  readonly onPick: (access: ShareAccessChoice) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const state = shareAccessButtonState(access);
  const interactive = shareAccessPickerInteractive({
    readOnly,
    locked,
    disabled,
    options,
  });
  // Not shared, the line says how to get a link; once shared the footer
  // says who can open it, so only a resource's own line stays.
  const description =
    pendingHint !== undefined
      ? pendingHint
      : access.kind === 'none'
        ? shareAccessDescription(access)
        : describe === undefined
          ? null
          : describe(access);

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
      // Already shared: the access and its link stay (the footer keeps
      // Copy link); a calm note says only changing it waits.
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
              // Under the picker's text: the ghost button has its own inset.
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
        // Aligned with the access label, under the glyph's column.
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
              testIdPrefix={p}
              onPick={(next): void => {
                setOpen(false);
                onPick(next);
              }}
            />
          ))}
          {menuNote !== undefined && (
            // Read through the menu's description, not as a stray item
            // between the options.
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

/**
 * Share panel v2 (CAN-8226): one panel for every resource that shares
 * through the common share modal. It shows the resource's current access as
 * a state, not a form: picking an audience in General access applies it at
 * once, with no Share button and no disabled dead end. A resource that was
 * never shared reads Not shared and has no link until an audience is
 * picked. Widening access copies the link and says so; going public asks
 * first. Stop sharing lives in the ⚙ menu behind its confirmation.
 *
 * The panel owns layout, the confirmations and the copy, never transport:
 * each resource passes its current access, link and `onChangeAccess`. It
 * never branches on the host; a capability a host lacks arrives as a
 * missing port or a greyed-out option with its reason.
 */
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
  owner,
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
  // CAN-9777 rule 2: each failure shows beside the review it applies to and
  // goes once a newer review replaces it.
  const panelError = useReviewBoundMessage(reviewRevision);
  const { message: error, set: setError } = panelError;
  // The open public confirmation, with the review it was opened for.
  const [publicConfirm, setPublicConfirm] = useState<{
    readonly reviewRevision: string | undefined;
  } | null>(null);
  const reviewRevisionRef = useRef(reviewRevision);
  reviewRevisionRef.current = reviewRevision;
  // A confirmation for an earlier review is closed: what it confirmed is
  // no longer what Share would send.
  const confirmingPublic =
    publicConfirm !== null && publicConfirm.reviewRevision === reviewRevision;
  const publicFailure = useReviewBoundMessage(reviewRevision);
  const { message: publicError, set: setPublicError } = publicFailure;
  // Rule P: a refusal that refreshes the review (the content changed since
  // its preview) can reach the panel before the refreshed review renders.
  // It lands on the confirmation, which the new review then closes: its
  // error moves to the panel, beside the refreshed review. One already
  // shown beside an older review (its refresh failed) goes with it.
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
  // The open Stop sharing confirmation, with the review it was opened for:
  // a refresh that shows another share closes it, so it never stops a share
  // the person didn't confirm.
  const [stopConfirm, setStopConfirm] = useState<{
    readonly reviewRevision: string | undefined;
  } | null>(null);
  const confirmingStop =
    stopConfirm !== null && stopConfirm.reviewRevision === reviewRevision;
  const [stopping, setStopping] = useState(false);
  const stopFailure = useReviewBoundMessage(reviewRevision);
  const { message: stopError, set: setStopError } = stopFailure;
  // A Stop refused as changed elsewhere refreshes the review, which closes
  // its confirmation: the refusal moves to the panel, as Rule P's does.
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
  // Counts successful copies, so a second copy inside the window restarts it
  // and is announced again.
  const [copyCount, setCopyCount] = useState(0);
  const [announced, setAnnounced] = useState(false);
  // Set in the effect, not only at creation: StrictMode mounts, cleans up
  // and mounts again, and the second mount must read as mounted.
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
  // The region is emptied and refilled in separate updates, so a repeat copy
  // is a new announcement rather than unchanged text.
  useEffect(() => {
    setAnnounced(false);
    if (!copied) return undefined;
    const timer = setTimeout(() => setAnnounced(true), COPY_ANNOUNCE_DELAY_MS);
    return (): void => clearTimeout(timer);
  }, [copied, copyCount]);

  const busy = applying !== null || stopping || accessPending;
  const shared = access.kind !== 'none';
  const shownLink = shared ? link : null;

  // CAN-10035: the pick waiting for Share, with the review it was made in.
  const staging = stagedAccess && !readOnly;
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
  // Rule S3, read here only: a pick made for another review, or while the
  // picker can't be used, reads as no pick.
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
      // Copied shows only after the write succeeds.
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
        // Rule S5: the staged pick is applied.
        if (mounted.current) setStagedPick(null);
        // A browser may refuse a clipboard write this long after the click;
        // then Copied doesn't show and Copy link stays available.
        if (
          widensShareAccess(before, result.access ?? next) &&
          result.link !== null &&
          mounted.current
        )
          await copyLink(result.link);
        return true;
      } catch (failure) {
        if (!mounted.current) return false;
        const message = resolveErrorMessage(failure);
        // The review changed while it was refused (e.g. the content changed
        // since its preview): its confirmation closed, so the panel shows
        // the error beside the refreshed review.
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
      onChangeAccess,
      resolveErrorMessage,
      setError,
      setPublicError,
    ],
  );

  const pick = (next: ShareAccessChoice): void => {
    if (busy) return;
    // Rule S2: staged, a pick sends nothing; only the primary button does.
    if (staging) {
      setStagedPick(
        sameShareAccess(next, access)
          ? null
          : { access: next, reviewRevision: reviewRevisionRef.current },
      );
      return;
    }
    if (sameShareAccess(next, access)) return;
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

  // Rule S2: the staged panel's only way to send or stop.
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

  const gearItems: ActionMenuItem[] = [
    ...menuItems.map(
      (item): ActionMenuItem => ({
        key: item.key,
        label: item.label,
        icon: item.icon,
        ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
        ...(item.testId === undefined ? {} : { testId: item.testId }),
        onSelect: item.onSelect,
      }),
    ),
    ...(stopSharing !== undefined && !readOnly && !staging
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
      {gearItems.length > 0 && (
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
      )}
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
      {gearItems.length > 0 && (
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
      )}
    </div>
  );

  // Not shared, General access already says how to get a link. A copy
  // never replaces it: Copy link itself reads Copied (CAN-8222).
  const statusLine = shared
    ? shareAccessStatusLine(access)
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
      {/* The glyph slot is always filled, so the button never resizes. */}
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

  // CAN-10655: once shared, Stop sharing is a quiet destructive action on
  // the left (same confirmation); Share stays the one primary button.
  const footer = staging ? (
    <div className="flex flex-col gap-3" data-testid={`${p}-footer`}>
      <Divider />
      <div className="relative flex items-center gap-2">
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
        <span className="flex-1" />
        {shared && copyLinkButton}
        {primary?.kind === 'share' && (
          <Button
            type="button"
            variant="primary"
            size="compact"
            // Busy, the button stays focusable (`aria-disabled`, from
            // `loading`) and keeps its spinner even once the refreshed
            // review already reads as shared.
            disabled={!primary.enabled && applying === null}
            loading={applying !== null}
            loadingLabel={SHARE_PANEL_COPY.sharing}
            data-testid={`${p}-primary`}
            data-action="share"
            onClick={pressPrimary}
          >
            {SHARE_PANEL_COPY.shareLabel}
          </Button>
        )}
      </div>
    </div>
  ) : (
    <div className="flex flex-col gap-3" data-testid={`${p}-footer`}>
      <Divider />
      <div className="relative flex items-center gap-2">
        <p
          role="status"
          className="min-w-0 flex-1 text-xs text-pretty fg-secondary"
          data-testid={`${p}-status`}
        >
          {statusLine}
        </p>
        {copyStatus}
        {shownLink !== null && openLink !== undefined && (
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
        {copyLinkButton}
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
      {header}
      {notes}
      <PeopleWithAccess
        access={withMemberCount(access, options)}
        owner={owner}
        testIdPrefix={p}
      />
      {blocked !== undefined ? (
        // One rendering for every blocked state: under General access, so
        // it never reads as part of the row above it.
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
          access={applying ?? staged ?? access}
          options={options}
          locked={locked}
          readOnly={readOnly}
          applying={applying !== null || accessPending}
          gateCopy={gateCopy}
          disabled={accessDisabled}
          describe={describeAccess}
          menuNote={accessMenuNote}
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
      {footer}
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
            // Only the review this confirmation was opened for may go ahead.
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
            // Only the review this confirmation was opened for may stop.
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
                // The share is gone even if the host already unmounted the
                // panel, so the toast and close still happen.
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
                // The review changed while it was refused (e.g. the share
                // was replaced elsewhere): its confirmation closed, so the
                // panel shows the error beside the refreshed review.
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
