'use client';

import type { CSSProperties, FormEvent, JSX, ReactNode } from 'react';
import { useOptionalSettingsHost } from '../host/settings-host';
import { withPrivacyClass } from './privacy-class';

/**
 * Hides a circle of the avatar under the 28px edit button, which sits 8px
 * out from the avatar's top right corner: its center is 6px in from each
 * edge, and the cut is the button's 14px radius plus a 3px gap.
 */
const AVATAR_CUTOUT_STYLE: CSSProperties = {
  maskImage:
    'radial-gradient(circle 17px at calc(100% - 6px) 6px, transparent 16.5px, black 17px)',
};

/**
 * The Account page's profile header: the person shown large and centered
 * (photo with its edit button on the corner, the name, the email), with the
 * host's rows under it. The loaded section and its loading skeleton both
 * draw it, so the skeleton keeps the header's exact layout without loading
 * the section.
 */
export function AccountProfileHeaderLayout({
  avatar,
  avatarEdit,
  nameInput,
  onNameSubmit,
  email,
  after,
}: {
  readonly avatar: ReactNode;
  /** Set into the avatar's top right corner. */
  readonly avatarEdit: ReactNode;
  readonly nameInput: ReactNode;
  readonly onNameSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  readonly email: string;
  /** The host's rows under the email, such as Switch account. */
  readonly after?: ReactNode;
}): JSX.Element {
  // Optional: the host's loading frame may draw the skeleton outside a host.
  const privacyClassName =
    useOptionalSettingsHost()?.privacy.blockClassName ?? '';
  return (
    <div
      className="flex flex-col items-center gap-2 pb-2 pt-8 text-center"
      data-testid="account-profile-header"
    >
      {/* The padding sets the name 12px under the avatar. */}
      <div className="relative pb-1">
        {/* The edit button's shape, plus a 3px gap, is cut out of the
            avatar, so the button reads as set into its corner. */}
        <span className="block" style={AVATAR_CUTOUT_STYLE}>
          {avatar}
        </span>
        <span className="absolute -right-2 -top-2">{avatarEdit}</span>
      </div>
      <div className="flex w-full min-w-0 flex-col items-center">
        <form
          className={withPrivacyClass('flex max-w-full', privacyClassName)}
          onSubmit={onNameSubmit}
        >
          {nameInput}
        </form>
        <span
          // `max-w-full`: a centred line that never wraps is as wide as
          // its text, so a long address ran out of the page both ways.
          className={withPrivacyClass(
            'max-w-full truncate text-s fg-secondary',
            privacyClassName,
          )}
          title={email}
          data-testid="account-email"
        >
          {email}
        </span>
      </div>
      <div className="flex w-full flex-col items-center gap-2 pt-3">
        {after}
      </div>
    </div>
  );
}
