function stageTarget(name: string): HTMLElement | null {
  const el = document.querySelector<HTMLElement>(`[data-target="${name}"]`);
  if (!el || el.matches('button, input, textarea')) return el;
  return el.querySelector<HTMLElement>('button') ?? el;
}

export function pointAt(name: string): void {
  const el = stageTarget(name);
  el?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
}

export function pointAway(name: string): void {
  const el = stageTarget(name);
  el?.dispatchEvent(
    new MouseEvent('mouseout', {
      bubbles: true,
      relatedTarget: document.body,
    }),
  );
}

export function press(name: string): void {
  stageTarget(name)?.click();
}
