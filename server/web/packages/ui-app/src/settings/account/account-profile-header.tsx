'use client';

import type { CSSProperties, FormEvent, JSX, ReactNode } from 'react';
import { useOptionalSettingsHost } from '../host/settings-host';
import { withPrivacyClass } from './privacy-class';

const AVATAR_CUTOUT_STYLE: CSSProperties = {
  maskImage:
    'radial-gradient(circle 17px at calc(100% - 6px) 6px, transparent 16.5px, black 17px)',
};

export function AccountProfileHeaderLayout({
  avatar,
  avatarEdit,
  nameInput,
  onNameSubmit,
  email,
  after,
}: {
  readonly avatar: ReactNode;
  readonly avatarEdit: ReactNode;
  readonly nameInput: ReactNode;
  readonly onNameSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  readonly email: string;
  readonly after?: ReactNode;
}): JSX.Element {
  const privacyClassName =
    useOptionalSettingsHost()?.privacy.blockClassName ?? '';
  return (
    <div
      className="flex flex-col items-center gap-2 pb-2 pt-8 text-center"
      data-testid="account-profile-header"
    >
      <div className="relative pb-1">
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
