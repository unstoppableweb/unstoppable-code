export function focusChatTextarea(): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLTextAreaElement>(
      '[data-chat-textarea]',
    );
    el?.focus();
  });
}
