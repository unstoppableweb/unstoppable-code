/** Which way the person moved between steps; nothing plays on first open. */
export type OnboardingDirection = 'none' | 'forward' | 'back';

/**
 * A step's content arriving from the side it travels from: it fades in and
 * slides 8px over 250ms on the app's curve (`ease-drawer`). Only opacity and
 * translate move. Under reduced motion it only fades. Nothing plays when the
 * dialog first opens (`data-direction="none"`).
 */
export const STEP_ENTER_CLASS =
  'transition-[opacity,translate] duration-250 ease-drawer data-[direction=forward]:starting:opacity-0 data-[direction=back]:starting:opacity-0 motion-safe:data-[direction=forward]:starting:translate-x-2 motion-safe:data-[direction=back]:starting:-translate-x-2';

/** The panel follows the title by 50ms, so the two land as one movement. */
export const STEP_PANEL_ENTER_CLASS = `${STEP_ENTER_CLASS} delay-50`;

/** A field rising into the actions' row as it fades in. */
export const FIELD_ENTER_CLASS =
  'transition-[opacity,translate] duration-300 ease-drawer starting:translate-y-3 starting:opacity-0 motion-reduce:transition-none';

/** The app's drawer curve, read from its token, for WAAPI motion. */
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
