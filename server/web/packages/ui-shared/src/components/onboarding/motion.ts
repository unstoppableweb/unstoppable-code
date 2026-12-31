export type OnboardingDirection = 'none' | 'forward' | 'back';

export const STEP_ENTER_CLASS =
  'transition-[opacity,translate] duration-250 ease-drawer data-[direction=forward]:starting:opacity-0 data-[direction=back]:starting:opacity-0 motion-safe:data-[direction=forward]:starting:translate-x-2 motion-safe:data-[direction=back]:starting:-translate-x-2';

export const STEP_PANEL_ENTER_CLASS = `${STEP_ENTER_CLASS} delay-50`;

export const FIELD_ENTER_CLASS =
  'transition-[opacity,translate] duration-300 ease-drawer starting:translate-y-3 starting:opacity-0 motion-reduce:transition-none';

export function drawerEasing(element: Element): string {
  return (
    getComputedStyle(element).getPropertyValue('--ease-drawer').trim() ||
    'ease-out'
  );
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
