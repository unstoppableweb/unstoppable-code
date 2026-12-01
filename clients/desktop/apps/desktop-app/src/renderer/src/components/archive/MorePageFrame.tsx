import type { JSX, ReactNode } from 'react';
import { PageTitlebar } from '@/components/shared/PageTitlebar';

/**
 * A More page's frame on desktop: the shared 40px top strip every page keeps,
 * then the page, which scrolls under it. The strip seats the page's title
 * 56px under the card's top edge, where Settings and every other page seat
 * theirs. It stays out of the window drag region, like the overlay it sits
 * in: the window's own top row above the card already drags.
 */
export function MorePageFrame({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <PageTitlebar dragRegion={false} />
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
