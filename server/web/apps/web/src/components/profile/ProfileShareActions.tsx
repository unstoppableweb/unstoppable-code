'use client';

import { useId, useRef, useState, type JSX } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Button,
  MENU_GAP,
  Menu,
  useCopyToClipboard,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import {
  CheckIcon,
  CopyIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';

interface ProfileShareActionsProps {
  /** Absolute profile URL to copy. */
  profileUrl: string;
  /** README badge markdown snippet (image linking to the profile). */
  badgeMarkdown: string;
}

type ProfileShareAction = 'copy-link' | 'copy-badge' | 'share-x' | 'native';

/**
 * Virality affordances behind a single Share menu: copy the profile link, copy
 * the README badge snippet, share to X, and the native share sheet when the
 * browser offers one. Client-only — the rest of the profile body is
 * server-rendered. Copy items show their "Copied" state in place without
 * closing the menu, mirroring the account dropdown's toggle behavior.
 *
 * Built on the shared floating action menu: the two copies share one icon,
 * the two shares another, and a hairline splits the groups.
 */
export function ProfileShareActions({
  profileUrl,
  badgeMarkdown,
}: ProfileShareActionsProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [lastCopied, setLastCopied] = useState<'link' | 'badge' | null>(null);
  const { copied: copyConfirmed, copy: copyText } = useCopyToClipboard({
    copiedDurationMs: 2000,
  });
  const copied = copyConfirmed ? lastCopied : null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const copy = (value: string, which: 'link' | 'badge'): void => {
    setLastCopied(which);
    void copyText(value);
  };

  // The menu only renders after a click (post-hydration), so feature-detecting
  // the native share sheet here cannot cause a server/client mismatch.
  const canNativeShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const copiedIcon = <CheckIcon aria-hidden="true" className="fg-success" />;
  const items: ActionMenuItem<ProfileShareAction>[] = [
    {
      key: 'copy-link',
      label: copied === 'link' ? 'Copied' : 'Copy profile link',
      icon: copied === 'link' ? copiedIcon : <CopyIcon />,
      testId: 'share-copy-link',
      onSelect: (): void => copy(profileUrl, 'link'),
    },
    {
      key: 'copy-badge',
      label: copied === 'badge' ? 'Copied' : 'Copy README badge',
      icon: copied === 'badge' ? copiedIcon : <CopyIcon />,
      testId: 'share-copy-badge',
      onSelect: (): void => copy(badgeMarkdown, 'badge'),
    },
    {
      key: 'share-x',
      label: 'Share on X',
      icon: <ShareIcon />,
      separatorBefore: true,
      testId: 'share-on-x',
      onSelect: (): void => {
        window.open(
          `https://x.com/intent/post?url=${encodeURIComponent(profileUrl)}`,
          '_blank',
          'noopener,noreferrer',
        );
      },
    },
  ];
  if (canNativeShare) {
    items.push({
      key: 'native',
      label: 'Share via…',
      icon: <ShareIcon />,
      testId: 'share-native',
      onSelect: (): void => {
        void navigator.share({ url: profileUrl }).catch(() => {
          // The user dismissing the share sheet rejects; nothing to do.
        });
      },
    });
  }

  return (
    <div className="relative" data-testid="public-profile-share">
      <Button
        ref={triggerRef}
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="public-profile-share-button"
      >
        <ShareIcon size="sm" aria-hidden="true" />
        Share
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </Button>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-center"
        gap={MENU_GAP}
        interaction="menu"
        data-testid="public-profile-share-menu"
        className="w-60"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(item): void => {
              item.onSelect?.();
              // A copy shows "Copied" in place, so the menu stays open.
              if (item.key === 'copy-link' || item.key === 'copy-badge') return;
              setOpen(false);
              triggerRef.current?.focus({ preventScroll: true });
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </div>
  );
}
