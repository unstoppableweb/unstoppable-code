'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import {
  Button,
  OrganizationFeedActivityMark,
  OrganizationFeedCard,
  TextLink,
  Tooltip,
  useCopyToClipboard,
} from '@canopy/ui-shared/components';
import {
  Check,
  ClipboardCheck,
  ExternalLink,
  Link2,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  FeedItem,
  PlanSharedFeedItem,
  WorktreeStartedFeedItem,
} from '@canopy/protocol';
import type { OrganizationMember } from '@canopy/protocol/settings/organization';
import { SettingsLink, useSettingsHost, useSettingsPrivacy } from '../host';
import { formatActor, formatRelativeTime } from './feed-format';
import { joinClassNames } from './join-class-names';
import { MemberAvatar } from './MemberAvatar';
import { memberProfileHref } from './profile-links';

/*
 * A feed card's chrome and the plain cards that need nothing beyond it,
 * without data reads or Markdown, kept apart from `team-feed-cards` so the
 * Timeline's loading skeleton draws the same cards without loading the rest.
 */

/**
 * Whether feed actors link to their organization member profile. A personal
 * organization has no member profiles, so its feed renders actors as text.
 */
const FeedActorProfileLinksContext = createContext(true);
export const FeedActorProfileLinksProvider =
  FeedActorProfileLinksContext.Provider;

export interface FeedCardShellProps {
  item: FeedItem;
  orgId: string;
  highlighted: boolean;
  icon: JSX.Element;
  /** Resolved org member for the actor, when available (drives the avatar). */
  member?: OrganizationMember | null;
  /** The bold lead line, e.g. "merged PR #42". */
  title: ReactNode;
  /** Optional internal route rendered next to the title. */
  internalLink?: { href: string; label: string };
  /** Optional external link rendered next to the title. */
  externalLink?: { href: string; label: string };
  /** Emphasized treatment for notification-worthy items (run failures). */
  tone?: 'default' | 'danger';
  children?: ReactNode;
}

export function FeedCardShell({
  item,
  orgId,
  highlighted,
  icon,
  member = null,
  title,
  internalLink,
  externalLink,
  tone = 'default',
  children,
}: FeedCardShellProps): JSX.Element {
  const actorLinked =
    useContext(FeedActorProfileLinksContext) && item.actor.displayName !== null;
  const { blockClassName } = useSettingsPrivacy();
  return (
    <OrganizationFeedCard
      tone={tone}
      highlighted={highlighted}
      id={`feed-item-${item.id}`}
      data-testid="feed-item"
      data-feed-item-id={item.id}
      data-feed-item-type={item.type}
    >
      <div className="flex items-start gap-3">
        <span
          className={joinClassNames('relative mt-0.5 shrink-0', blockClassName)}
          data-testid="feed-item-avatar"
        >
          {actorLinked ? (
            <SettingsLink
              href={memberProfileHref(orgId, item.actor.userId)}
              data-testid="feed-actor-avatar-link"
              aria-label={`View ${formatActor(item.actor)}'s profile`}
              className="block rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-focus"
            >
              <MemberAvatar
                name={member?.name ?? item.actor.displayName ?? ''}
                image={member?.image ?? null}
                size="lg"
              />
            </SettingsLink>
          ) : (
            <MemberAvatar
              name={member?.name ?? item.actor.displayName ?? ''}
              image={member?.image ?? null}
              size="lg"
            />
          )}
          <OrganizationFeedActivityMark tone={tone}>
            {icon}
          </OrganizationFeedActivityMark>
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-s">
            {actorLinked ? (
              <SettingsLink
                href={memberProfileHref(orgId, item.actor.userId)}
                data-testid="feed-actor-link"
                className={joinClassNames(
                  'font-medium fg-primary hover:underline',
                  blockClassName,
                )}
              >
                {formatActor(item.actor)}
              </SettingsLink>
            ) : (
              <span
                className={joinClassNames(
                  'font-medium fg-primary',
                  blockClassName,
                )}
              >
                {formatActor(item.actor)}
              </span>
            )}
            <span className={joinClassNames('fg-primary', blockClassName)}>
              {title}
            </span>
            {internalLink && (
              <SettingsLink
                href={internalLink.href}
                className="inline-flex items-center gap-1 fg-accent hover:underline"
              >
                {internalLink.label}
              </SettingsLink>
            )}
            {externalLink && (
              <TextLink
                href={externalLink.href}
                target="_blank"
                rel="noreferrer"
                withIcon
              >
                {externalLink.label}
                <ExternalLink size={12} />
              </TextLink>
            )}
          </div>
          {children && (
            <div
              className={joinClassNames('text-s fg-secondary', blockClassName)}
            >
              {children}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <time className="text-xs fg-secondary" dateTime={item.occurredAt}>
            {formatRelativeTime(item.occurredAt)}
          </time>
          <CopyPermalinkButton orgId={orgId} itemId={item.id} />
        </div>
      </div>
    </OrganizationFeedCard>
  );
}

interface CopyPermalinkButtonProps {
  orgId: string;
  itemId: string;
}

function CopyPermalinkButton({
  orgId,
  itemId,
}: CopyPermalinkButtonProps): JSX.Element {
  const { copied, copy: copyText } = useCopyToClipboard();
  const host = useSettingsHost();

  const copy = async (): Promise<void> => {
    // Permalinks always name the web feed, even when copied from desktop.
    const origin = host.webOrigin();
    // A rejected write (permissions / insecure context) stays quiet.
    await copyText(
      `${origin}/organization/${orgId}/feed/${encodeURIComponent(itemId)}`,
    );
  };

  // The same capsule in both states, so focus stays on it: the circle with
  // the link glyph, then the labelled "Copied" confirmation. One tooltip
  // wraps both, so swapping them keeps the wrapper and focus; it stays quiet
  // while "Copied" shows.
  return (
    <Tooltip label="Copy link to this activity" suppressed={copied}>
      {copied ? (
        <Button
          variant="secondary"
          size="compact"
          onClick={() => void copy()}
          data-testid="feed-item-copy-link"
          aria-label="Copy link to this activity"
        >
          <ClipboardCheck size={13} />
          Copied
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          onClick={() => void copy()}
          data-testid="feed-item-copy-link"
          aria-label="Copy link to this activity"
        >
          <Link2 size={13} />
        </Button>
      )}
    </Tooltip>
  );
}

export function MetaRow({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs fg-secondary">
      {children}
    </div>
  );
}

export interface TypedCardProps<T extends FeedItem> {
  item: T;
  orgId: string;
  highlighted: boolean;
  member?: OrganizationMember | null;
}

export function PlanSharedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<PlanSharedFeedItem>): JSX.Element {
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<ShareIcon size={16} />}
      title="shared a plan"
      internalLink={{
        href: `/plans/${encodeURIComponent(item.sharedPlanId)}`,
        label: 'View plan',
      }}
    >
      <p className="font-medium fg-primary">{item.title}</p>
    </FeedCardShell>
  );
}

export function WorktreeStartedCard({
  item,
  orgId,
  highlighted,
  member,
}: TypedCardProps<WorktreeStartedFeedItem>): JSX.Element {
  return (
    <FeedCardShell
      item={item}
      orgId={orgId}
      highlighted={highlighted}
      member={member}
      icon={<Check size={16} />}
      title={
        item.workspaceName ? (
          <>
            started work in{' '}
            <span className="font-medium fg-primary">{item.workspaceName}</span>
          </>
        ) : (
          'started a new worktree'
        )
      }
    >
      <p className="truncate font-mono text-xs">{item.branchName}</p>
    </FeedCardShell>
  );
}
