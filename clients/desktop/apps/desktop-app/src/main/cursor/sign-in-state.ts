import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * Whether Cursor's login is known to need a sign-in (CAN-9418): a chat's
 * verified login refusal, model discovery's expired-login failure, or an
 * account read that found no account. Cleared only by proof the login
 * works: an account read that finds one, a fresh model discovery that
 * authenticated, or a completed sign-in; Disconnect also clears it, since a
 * disconnected runtime reads as disabled. Starting a sign-in doesn't clear
 * it, so a cancelled one leaves the login reported as signed out. An account
 * read without an email is inconclusive and leaves it unchanged. Results
 * land in the order their observations started (see below).
 *
 * Kept apart from the deferred connection module so Remote Control's
 * projection can read it synchronously without loading the Cursor runtime.
 */
let required = false;
/**
 * Every observation of the login (an account read, a model discovery, a
 * refusal, a sign-in or a disconnect) takes a number when it starts, and its
 * result lands only if nothing that started later has landed: whatever order
 * results arrive in, the newest observation decides.
 */
let started = 0;
let landed = 0;
const listeners = new Set<() => void>();

export function peekCursorSignInRequired(): boolean {
  return required;
}

/** Starts an observation; pass the number to {@link settleCursorSignIn}. */
export function beginCursorSignInObservation(): number {
  started += 1;
  return started;
}

/** Whether an observation is still the newest to land, so it may write. */
export function isCursorSignInObservationCurrent(observation: number): boolean {
  return observation > landed;
}

/**
 * Lands an observation's conclusive result. Returns false, changing nothing,
 * when a later-started observation already landed.
 */
export function settleCursorSignIn(
  observation: number,
  signInRequired: boolean,
): boolean {
  if (observation <= landed) return false;
  landed = observation;
  setRequired(signInRequired);
  return true;
}

/**
 * Records an observation that is conclusive the moment it happens: a refusal
 * Cursor confirmed, a completed sign-in or a confirmed disconnect. It is
 * newer than every observation still running.
 */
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

/** Runs `listener` whenever the flag changes; returns the unsubscribe. */
export function onCursorSignInRequiredChanged(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
