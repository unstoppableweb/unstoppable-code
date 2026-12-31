import type { JSX } from 'react';
import { PageTitlebar } from '@/components/shared/PageTitlebar';

/**
 * A More page's top bar on desktop, passed to the shared page as its
 * `topBar`: the shared 40px strip every page keeps. It sits inside the page's
 * scroller, as on Bots and Feed, so it scrolls away with the header instead of
 * cropping the page under an empty band. It stays out of the window drag
 * region, like the overlay it sits in: the window's own top row above the
 * card already drags.
 */
export function MorePageTopBar(): JSX.Element {
  return <PageTitlebar dragRegion={false} />;
}
