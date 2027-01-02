import { Badge } from '../primitives/Badge';
import {
  useEffect,
  useRef,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { AgentIcon, WarningIcon } from '../icons/AppIcons';
import { ChevronDownIcon } from '../icons/ChevronDownIcon';
import { ChevronRightIcon } from '../icons/ChevronRightIcon';
import { PencilIcon } from '../icons/PencilIcon';
import { TrashIcon } from '../icons/TrashIcon';
import {
  formatPlanCommentTime,
  type PlanReviewAuthorKind,
} from '../lib/plan-comments';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import type { StatusGlyphState } from '../lib/status-glyph';
import { Button } from '../primitives/Button';
import {
  DISPLAY_AVATAR_GLYPH_SIZE,
  DisplayAvatar,
} from '../primitives/DisplayAvatar';
import { HoverCard } from '../primitives/HoverCard';
import { Stack } from '../primitives/Stack';
import { Tooltip } from '../primitives/Tooltip';
import { StatusGlyph } from '../primitives/StatusGlyph';
import { isCoarsePointerNow, useMediaQuery } from '../primitives/useMediaQuery';

export interface PlanReviewAuthor {
  name: string;
  kind: PlanReviewAuthorKind;
  isYou?: boolean;
}

export interface CommentAvatarProps {
  author: PlanReviewAuthor;
  compact?: boolean;
}

export function CommentAvatar({
  author,
  compact = false,
}: CommentAvatarProps): JSX.Element {
  const size = compact ? 'sm' : 'md';
  return (
    <span className="flex shrink-0 self-start rounded-full bg-card ring-2 ring-card">
      <DisplayAvatar
        name={author.name}
        size={size}
        glyph={
          author.kind === 'agent' ? (
            <AgentIcon size={DISPLAY_AVATAR_GLYPH_SIZE[size]} />
          ) : undefined
        }
      />
    </span>
  );
}

export interface PlanReviewCommentProps {
  author: PlanReviewAuthor;
  timestamp?: string;
  children: ReactNode;
  actions?: ReactNode;
  pending?: boolean;
  compact?: boolean;
  dataTestId?: string;
}

export function PlanReviewComment({
  author,
  timestamp,
  children,
  actions,
  pending = false,
  compact = false,
  dataTestId,
}: PlanReviewCommentProps): JSX.Element {
  const time = timestamp ? formatPlanCommentTime(timestamp) : null;
  return (
    <li className="relative flex gap-2.5" data-testid={dataTestId}>
      <CommentAvatar author={author} compact={compact} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-x-2 gap-y-0.5">
          <span
            className={`${author.kind === 'agent' ? '' : `${REPLAY_BLOCK_CLASS} `}truncate text-xs font-semibold fg-primary`}
          >
            {author.name}
          </span>
          {author.isYou && <Badge>you</Badge>}
          {author.kind === 'agent' && <Badge>agent</Badge>}
          {time && (
            <time
              dateTime={timestamp}
              title={time.absolute}
              className="text-2xs fg-secondary"
            >
              {time.relative}
            </time>
          )}
          {pending && (
            <Badge tone="warning" icon={WarningIcon}>
              Not sent
            </Badge>
          )}
          {actions && (
            <div className="ml-auto flex items-center">{actions}</div>
          )}
        </div>
        <div
          className={`mt-0.5 break-words fg-primary ${
            compact ? 'text-xs' : 'text-s'
          }`}
        >
          {children}
        </div>
      </div>
    </li>
  );
}

export interface PlanReviewCommentActionsProps {
  onEdit: () => void;
  onDelete: () => void;
  editTestId?: string;
  deleteTestId?: string;
}

export function PlanReviewCommentActions({
  onEdit,
  onDelete,
  editTestId,
  deleteTestId,
}: PlanReviewCommentActionsProps): JSX.Element {
  return (
    <>
      <Tooltip label="Edit unsubmitted comment">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onEdit}
          aria-label="Edit comment"
          data-testid={editTestId}
          className="-my-1.5"
        >
          <PencilIcon size="sm" />
        </Button>
      </Tooltip>
      <Tooltip label="Delete unsubmitted comment">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onDelete}
          aria-label="Delete comment"
          data-testid={deleteTestId}
          className="-my-1.5"
        >
          <TrashIcon size="sm" />
        </Button>
      </Tooltip>
    </>
  );
}

export interface PlanReviewThreadReference {
  text: string;
  outdated?: boolean;
  icon?: ReactNode;
  iconLabel?: string;
  badge?: ReactNode;
  onActivate?: () => void;
  activateLabel?: string;
}

export interface PlanReviewThreadProps {
  status: 'open' | 'resolved';
  commentCount: number;
  reference?: PlanReviewThreadReference;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  active?: boolean;
  compact?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  dataTestId?: string;
  dataAttributes?: Record<string, string>;
}

function planReviewThreadGlyphState(
  status: PlanReviewThreadProps['status'],
): StatusGlyphState {
  return status === 'resolved' ? 'done' : 'needs-you';
}

export function PlanReviewThread({
  status,
  commentCount,
  reference,
  collapsed = false,
  onToggleCollapsed,
  active = false,
  compact = false,
  children,
  footer,
  dataTestId,
  dataAttributes,
}: PlanReviewThreadProps): JSX.Element {
  const resolved = status === 'resolved';
  return (
    <div
      data-testid={dataTestId}
      {...dataAttributes}
      className={`overflow-hidden rounded-lg border bg-card transition-colors focus-rings-inset ${
        active ? 'border-line-accent' : ''
      }`}
    >
      <div
        className={`flex items-center gap-2 border-b bg-fg-primary/[0.02] px-3 ${
          compact ? 'py-1.5' : 'py-2'
        }`}
      >
        {onToggleCollapsed && (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Comments"
            data-testid={dataTestId ? `${dataTestId}-toggle` : undefined}
            className="-my-1.5 -ml-2"
          >
            {collapsed ? (
              <ChevronRightIcon size="sm" />
            ) : (
              <ChevronDownIcon size="sm" />
            )}
          </Button>
        )}
        <span
          className={`flex shrink-0 items-center gap-1 text-2xs font-semibold ${
            resolved ? 'fg-success' : 'fg-secondary'
          }`}
        >
          <StatusGlyph state={planReviewThreadGlyphState(status)} size={12} />
          {resolved ? 'Resolved' : 'Open'}
        </span>
        <span className="shrink-0 text-2xs fg-secondary">
          · {commentCount} {commentCount === 1 ? 'comment' : 'comments'}
        </span>
        {reference?.badge}
        {reference?.icon && (
          <span
            className="shrink-0 fg-secondary"
            role="img"
            aria-label={reference.iconLabel}
            title={reference.iconLabel}
          >
            {reference.icon}
          </span>
        )}
        {reference ? (
          reference.onActivate ? (
            <HoverCard
              content={reference.activateLabel ?? reference.text}
              triggerWrapperClassName="min-w-0 flex-1"
              surfaceClassName="w-max max-w-96"
              surfacePadding="compact"
            >
              <Button
                variant="link"
                onClick={reference.onActivate}
                aria-label={reference.activateLabel ?? reference.text}
                className="w-full min-w-0"
              >
                <span className="block truncate text-left text-2xs italic">
                  {reference.text}
                </span>
              </Button>
            </HoverCard>
          ) : (
            <span className="min-w-0 flex-1 truncate text-2xs italic fg-secondary/90">
              {reference.text}
            </span>
          )
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {reference?.outdated && <Badge tone="warning">outdated</Badge>}
      </div>
      {!collapsed && (
        <div className={compact ? 'px-3 py-2.5' : 'px-3.5 py-3'}>
          <Stack gap="item">
            <ThreadSpine compact={compact}>{children}</ThreadSpine>
            {footer && <div>{footer}</div>}
          </Stack>
        </div>
      )}
    </div>
  );
}

function ThreadSpine({
  compact,
  children,
}: {
  compact: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-3 bottom-3 w-px bg-line-base/70 ${
          compact ? 'left-2.25' : 'left-2.75'
        }`}
      />
      <ul className={`relative flex flex-col ${compact ? 'gap-3' : 'gap-3.5'}`}>
        {children}
      </ul>
    </div>
  );
}

export interface PlanCommentComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  viewer?: PlanReviewAuthor;
  placeholder?: string;
  submitLabel?: string;
  submitDisabled?: boolean;
  secondaryAction?: {
    label: string;
    onClick: () => void;
    dataTestId?: string;
  };
  compact?: boolean;
  autoFocus?: boolean;
  inputTestId?: string;
  submitTestId?: string;
  'aria-label'?: string;
}

const pendingReplyTextareas = new Set<HTMLTextAreaElement>();
let replyResizeQueued = false;

function queueReplyResize(textarea: HTMLTextAreaElement): void {
  pendingReplyTextareas.add(textarea);
  if (replyResizeQueued) return;

  replyResizeQueued = true;
  queueMicrotask((): void => {
    replyResizeQueued = false;
    const textareas = [...pendingReplyTextareas];
    pendingReplyTextareas.clear();

    for (const field of textareas) {
      field.style.height = 'auto';
    }
    const measurements = textareas.map((field) => ({
      field,
      height: field.scrollHeight,
    }));
    for (const { field, height } of measurements) {
      field.style.height = `${height}px`;
    }
  });
}

export function PlanCommentComposer({
  value,
  onChange,
  onSubmit,
  viewer,
  placeholder = 'Reply… (Enter to send, Shift+Enter for a new line)',
  submitLabel = 'Reply',
  submitDisabled,
  secondaryAction,
  compact = false,
  autoFocus = false,
  inputTestId,
  submitTestId,
  'aria-label': ariaLabel = submitLabel,
}: PlanCommentComposerProps): JSX.Element {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const disabled = submitDisabled ?? value.trim().length === 0;
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');

  useEffect(() => {
    if (autoFocus && !isCoarsePointerNow()) {
      textareaRef.current?.focus();
    }
  }, [autoFocus]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    queueReplyResize(el);
    return (): void => {
      pendingReplyTextareas.delete(el);
    };
  }, [value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      !isCoarsePointer
    ) {
      event.preventDefault();
      if (!disabled) {
        onSubmit();
      }
    }
  };

  return (
    <div className="flex gap-2.5">
      {viewer && <CommentAvatar author={viewer} compact={compact} />}
      <div className="min-w-0 flex-1 rounded-lg border bg-base focus-within:border-line-focus">
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={1}
          aria-label={ariaLabel}
          data-testid={inputTestId}
          placeholder={placeholder}
          className={`block max-h-48 w-full resize-none bg-transparent px-2.5 py-2 fg-primary outline-none pointer-coarse:text-m ${
            compact ? 'text-xs' : 'text-s'
          }`}
        />
        <div className="flex items-center justify-end gap-2 border-t px-2 py-1.5">
          {secondaryAction && (
            <Button
              variant="ghost"
              size="compact"
              onClick={secondaryAction.onClick}
              data-testid={secondaryAction.dataTestId}
              className="mr-auto"
            >
              {secondaryAction.label}
            </Button>
          )}
          <Button
            variant="primary"
            size="compact"
            onClick={onSubmit}
            disabled={disabled}
            data-testid={submitTestId}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
