export const SETTINGS_OFFSCREEN_ATTRIBUTE = 'data-settings-offscreen';

export interface BeginSettingsScrollTargetOptions {
  onConsume: () => void;
  attemptIntervalMs?: number;
  maxAttempts?: number;
  settleMs?: number;
  highlightMs?: number;
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function findScrollParent(element: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = element.parentElement;
  while (node) {
    const { overflowY } = window.getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

export function beginSettingsScrollTarget(
  testId: string,
  options: BeginSettingsScrollTargetOptions,
): () => void {
  const {
    onConsume,
    attemptIntervalMs = 150,
    maxAttempts = 20,
    settleMs = 6000,
    highlightMs = 3600,
  } = options;

  let cancelled = false;
  let attempts = 0;
  const cleanups: Array<() => void> = [];
  const teardown = (): void => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  };

  const findTarget = (): HTMLElement | null =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        `[data-testid="${escapeAttributeValue(testId)}"]`,
      ),
    ).find(
      (match) => match.closest(`[${SETTINGS_OFFSCREEN_ATTRIBUTE}]`) === null,
    ) ?? null;

  const holdCentered = (found: HTMLElement): void => {
    let target = found;
    let highlighted = true;
    const center = (): void => {
      target.scrollIntoView?.({ block: 'center' });
    };
    center();
    target.focus?.({ preventScroll: true });
    target.classList.add('workspace-highlight-pulse');
    const highlightTimer = window.setTimeout(() => {
      highlighted = false;
      target.classList.remove('workspace-highlight-pulse');
    }, highlightMs);
    cleanups.push(() => {
      window.clearTimeout(highlightTimer);
      target.classList.remove('workspace-highlight-pulse');
    });
    const reacquire = (): void => {
      if (target.isConnected) return;
      const replacement = findTarget();
      if (replacement === null) return;
      target = replacement;
      target.focus?.({ preventScroll: true });
      if (highlighted) target.classList.add('workspace-highlight-pulse');
    };

    const scrollParent = findScrollParent(target);
    if (!scrollParent || typeof MutationObserver !== 'function') {
      const consumeTimer = window.setTimeout(onConsume, highlightMs);
      cleanups.push(() => window.clearTimeout(consumeTimer));
      return;
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      teardown();
      onConsume();
    };
    const observer = new MutationObserver(() => {
      reacquire();
      window.requestAnimationFrame(center);
    });
    observer.observe(scrollParent, {
      childList: true,
      subtree: true,
      attributes: true,
    });
    const settleTimer = window.setTimeout(release, settleMs);
    for (const event of [
      'wheel',
      'touchmove',
      'pointerdown',
      'keydown',
    ] as const) {
      scrollParent.addEventListener(event, release, { passive: true });
      cleanups.push(() => scrollParent.removeEventListener(event, release));
    }
    cleanups.push(() => {
      observer.disconnect();
      window.clearTimeout(settleTimer);
    });
  };

  const tryFind = (): void => {
    if (cancelled) return;
    const target = findTarget();
    if (target) {
      holdCentered(target);
      return;
    }
    attempts += 1;
    if (attempts >= maxAttempts) {
      onConsume();
      return;
    }
    const retryTimer = window.setTimeout(tryFind, attemptIntervalMs);
    cleanups.push(() => window.clearTimeout(retryTimer));
  };
  tryFind();

  return (): void => {
    cancelled = true;
    teardown();
  };
}
