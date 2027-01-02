const STICKY_USER_HEIGHT_ATTRIBUTE = 'data-chat-sticky-user-height';

export function publishStickyUserHeight(
  section: HTMLElement,
  height: string | undefined,
): void {
  if (height === undefined) {
    section.removeAttribute(STICKY_USER_HEIGHT_ATTRIBUTE);
  } else if (section.getAttribute(STICKY_USER_HEIGHT_ATTRIBUTE) !== height) {
    section.setAttribute(STICKY_USER_HEIGHT_ATTRIBUTE, height);
  }
}

export function readStickyUserHeight(section: HTMLElement): number {
  const height = Number.parseFloat(
    section.getAttribute(STICKY_USER_HEIGHT_ATTRIBUTE) ?? '',
  );
  return Number.isFinite(height) ? height : 0;
}
