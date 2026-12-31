export function revealDisclosure(
  trigger: HTMLButtonElement,
  scope: 'local' | 'turn',
): void {
  const view = trigger.ownerDocument.defaultView;
  if (!view || view.matchMedia('(prefers-reduced-motion: reduce)').matches)
    return;
  const root =
    scope === 'turn'
      ? turnRoot(trigger)
      : trigger.closest('[data-chat-disclosure]');
  if (!root) return;
  const selector =
    scope === 'turn'
      ? ':scope > [data-role="assistant"], :scope > [data-testid^="chat-tool-step"]'
      : ':scope > [data-chat-reveal-body]';
  const existing = new Set(
    scope === 'turn' ? root.querySelectorAll<HTMLElement>(selector) : [],
  );
  view.requestAnimationFrame(() => {
    if (
      !trigger.isConnected ||
      trigger.getAttribute('aria-expanded') !== 'true'
    )
      return;
    const targets = Array.from(root.querySelectorAll<HTMLElement>(selector))
      .filter((target) => !existing.has(target))
      .flatMap((target) => {
        if (target.hasAttribute('data-chat-disclosure')) return [target];
        const rows = Array.from(
          target.querySelectorAll<HTMLElement>('[data-chat-disclosure]'),
        );
        return rows.length === 0
          ? [target]
          : rows.filter(
              (row) =>
                !rows.some((other) => other !== row && other.contains(row)),
            );
      });
    for (const [index, target] of targets.entries()) {
      if (typeof target.animate !== 'function') continue;
      target.getAnimations().forEach((animation) => animation.cancel());
      target.animate(
        [
          { opacity: 0, transform: 'translateY(2px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        {
          duration: 180,
          delay: Math.min(index * 24, 96),
          fill: 'backwards',
          easing: 'cubic-bezier(0.215, 0.61, 0.355, 1)',
        },
      );
    }
  });
}

function turnRoot(trigger: HTMLElement): Element | null {
  const own = trigger.closest('[data-chat-turn-group]');
  if (own) return own;
  const head = trigger.closest<HTMLElement>('[data-sticky-user-message-id]');
  const id = head?.dataset.stickyUserMessageId;
  if (!head || id === undefined) return null;
  return (
    head.parentElement?.querySelector(
      `[data-chat-turn-group="${CSS.escape(id)}"]`,
    ) ?? null
  );
}
