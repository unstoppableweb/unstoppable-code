import type { MouseEvent as ReactMouseEvent } from 'react';

export function routeAnchorClick(
  event: ReactMouseEvent<HTMLAnchorElement>,
  href: string,
  onNavigateHref: ((href: string) => void) | undefined,
): void {
  if (
    onNavigateHref === undefined ||
    event.defaultPrevented ||
    !opensAnchorInPlace(event)
  ) {
    return;
  }
  event.preventDefault();
  onNavigateHref(href);
}

export function opensAnchorInPlace(
  event: ReactMouseEvent<HTMLAnchorElement>,
): boolean {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  const target = event.currentTarget.getAttribute('target');
  return target === null || target === '' || target === '_self';
}
