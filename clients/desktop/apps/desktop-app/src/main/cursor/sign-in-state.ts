import { logMainProcessWarn } from '../lib/main-process-logging';

let required = false;
let started = 0;
let landed = 0;
const listeners = new Set<() => void>();

export function peekCursorSignInRequired(): boolean {
  return required;
}

export function beginCursorSignInObservation(): number {
  started += 1;
  return started;
}

export function isCursorSignInObservationCurrent(observation: number): boolean {
  return observation > landed;
}

export function settleCursorSignIn(
  observation: number,
  signInRequired: boolean,
): boolean {
  if (observation <= landed) return false;
  landed = observation;
  setRequired(signInRequired);
  return true;
}

export function recordCursorSignIn(signInRequired: boolean): void {
  settleCursorSignIn(beginCursorSignInObservation(), signInRequired);
}

function setRequired(next: boolean): void {
  if (required === next) return;
  required = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[cursor] Sign-in state listener failed', error);
    }
  }
}

export function onCursorSignInRequiredChanged(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
