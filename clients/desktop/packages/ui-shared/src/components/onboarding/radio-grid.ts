import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from 'react';

/**
 * Press feedback for onboarding's choices: in over 100ms, back over 200ms on
 * the app's curve (`ease-drawer`), a transition so a quick tap turns back
 * from where it is. Small controls go to 98%.
 */
export const CONTROL_PRESS_CLASS =
  'duration-200 ease-drawer active:duration-100 active:scale-98';

function radiosIn(group: HTMLElement): HTMLButtonElement[] {
  return Array.from(
    group.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  );
}

/**
 * One tab stop for a group of radios, and arrow keys that move and choose:
 * left and right by one, up and down by a row of `columns`. No wrapping.
 */
export function useRadioGrid(columns: number): {
  readonly groupRef: RefObject<HTMLDivElement | null>;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
} {
  const groupRef = useRef<HTMLDivElement | null>(null);

  // Roving tab stop: the chosen radio, or the first one.
  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const radios = radiosIn(group);
    const stop =
      radios.find((radio) => radio.getAttribute('aria-checked') === 'true') ??
      radios[0];
    for (const radio of radios) radio.tabIndex = radio === stop ? 0 : -1;
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const group = groupRef.current;
    const step =
      event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowLeft'
          ? -1
          : event.key === 'ArrowDown'
            ? columns
            : event.key === 'ArrowUp'
              ? -columns
              : 0;
    if (!group || step === 0) return;
    const radios = radiosIn(group);
    const current = radios.findIndex((radio) => radio === event.target);
    // Not on a radio: the arrow belongs to a card's own field.
    if (current === -1) return;
    event.preventDefault();
    const next = radios[current + step];
    next?.focus();
    next?.click();
  };

  return { groupRef, onKeyDown };
}
