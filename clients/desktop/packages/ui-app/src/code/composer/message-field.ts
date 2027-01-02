export function messageField(composer: HTMLElement | null): HTMLElement | null {
  return (
    composer?.querySelector<HTMLElement>('[data-chat-textarea]') ??
    composer?.querySelector<HTMLElement>(
      '[contenteditable="true"], textarea',
    ) ??
    null
  );
}
