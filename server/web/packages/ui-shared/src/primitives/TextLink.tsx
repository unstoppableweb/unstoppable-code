import { forwardRef, type AnchorHTMLAttributes, type JSX } from 'react';
import { buttonClassName } from './Button';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { opensInNewTab } from '../lib/link-target';
import {
  INLINE_CHIP_CLASS,
  INTERACTIVE_CLASS,
  ROW_TRIGGER_CLASS,
} from './control-button-shared';
import {
  sidebarNavIconItemClassName,
  sidebarNavItemClassName,
} from './sidebar-item-classes';

/**
 * - `accent`: a link that stands on its own (a row's "View on GitHub").
 *   Accent ink, underlined on hover; the same look as `Button variant="link"`.
 * - `quiet`: a secondary link beside a primary fact (a check's "Details").
 * - `inline`: a link inside a sentence, Markdown included. The underline
 *   stays faintly visible, so the link is not shown by colour alone
 *   (WCAG 1.4.1).
 *
 * A link that looks like a button is `Button` with an `href`; a row that
 * opens a page is `ListRowLink`. The remaining entries are chips and rows
 * still waiting for their own home (CAN-9759); add nothing to them.
 */
export type TextLinkVariant =
  | 'accent'
  | 'quiet'
  | 'inline'
  | 'mention'
  | 'capability'
  | 'mcp-title'
  | 'worktree-pr-badge'
  | 'worktree-pr-metadata'
  | 'sidebar-navigation';

/** The prose link look, shared with agent transcripts. */
export const TEXT_LINK_INLINE_CLASS =
  'fg-accent underline decoration-accent/30 decoration-1 underline-offset-4 transition-[text-decoration-color] hover:decoration-current focus-visible:decoration-current';

const VARIANT_CLASS_NAMES: Record<TextLinkVariant, string> = {
  accent: buttonClassName({ variant: 'link' }),
  quiet: 'focus-ring rounded fg-secondary transition-colors hover:fg-primary',
  inline: TEXT_LINK_INLINE_CLASS,
  mention: INLINE_CHIP_CLASS,
  capability: INTERACTIVE_CLASS,
  'mcp-title':
    'focus-ring rounded text-left hover:underline min-w-0 break-words fg-primary',
  'worktree-pr-badge':
    'inline-flex items-center whitespace-nowrap text-2xs font-normal leading-4',
  'worktree-pr-metadata':
    'inline-flex h-4 items-center gap-1 whitespace-nowrap rounded px-0.5 align-bottom font-normal leading-4 transition-colors',
  'sidebar-navigation': '',
};

const LINK_SIZE_CLASSES = { xs: 'text-xs', s: 'text-s' } as const;

export type WorktreePrLinkTone =
  | ''
  | 'fg-destructive'
  | 'fg-warning'
  | 'fg-success'
  | 'fg-secondary';

export interface TextLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'size'
> {
  href: string;
  variant?: TextLinkVariant;
  size?: keyof typeof LINK_SIZE_CLASSES;
  emphasis?: 'medium';
  /** Align an icon beside the link label. */
  withIcon?: boolean;
  row?: boolean;
  compact?: boolean;
  tone?: WorktreePrLinkTone;
  navigation?: {
    selected: boolean;
    touch: boolean;
    layout: 'row' | 'icon' | 'label';
  };
  replayBlock?: boolean;
  /** Placement only (`self-start`, `shrink-0`, margins); never colour or type. */
  className?: string;
}

export { opensInNewTab };

/** The link look for an element `TextLink` cannot render, such as `next/link`. */
export function textLinkClassName(
  variant: TextLinkVariant = 'accent',
  className = '',
): string {
  return `${VARIANT_CLASS_NAMES[variant]} ${className}`.trim();
}

/**
 * A text link. It takes the size of the copy around it. An absolute web URL
 * opens in a new tab unless the caller passes `target`.
 */
export const TextLink = forwardRef<HTMLAnchorElement, TextLinkProps>(
  function TextLink(
    {
      href,
      variant = 'accent',
      className = '',
      size,
      emphasis,
      withIcon,
      row,
      compact,
      tone,
      navigation,
      replayBlock,
      ...props
    },
    ref,
  ): JSX.Element {
    const external = opensInNewTab(href);
    let recipe = VARIANT_CLASS_NAMES[variant];
    if (variant === 'capability' && row) recipe = ROW_TRIGGER_CLASS;
    if (variant === 'mcp-title' && !compact) recipe += ' text-s font-medium';
    if (variant === 'worktree-pr-metadata' && tone) recipe += ` ${tone}`;
    if (variant === 'sidebar-navigation' && navigation) {
      recipe =
        navigation.layout === 'row'
          ? sidebarNavItemClassName(navigation.selected, navigation.touch)
          : sidebarNavIconItemClassName(navigation.selected);
      if (navigation.layout === 'label')
        recipe += ' w-auto min-w-0 px-2 text-s';
    }
    const classes = [
      recipe,
      size && LINK_SIZE_CLASSES[size],
      emphasis && 'font-medium',
      withIcon && 'inline-flex items-center gap-1',
      replayBlock && REPLAY_BLOCK_CLASS,
      className,
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <a
        ref={ref}
        href={href}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
        {...props}
        className={classes}
      />
    );
  },
);
