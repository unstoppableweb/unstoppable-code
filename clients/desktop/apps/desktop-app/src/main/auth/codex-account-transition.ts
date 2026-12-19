/**
 * Native Codex sign-in changes whose old account may still be served
 * (CAN-9909): while their sessions are retired and, for a terminal sign-in,
 * until the shared app-server is suspended. While one drains, the shared
 * app-server may still answer for the previous account, so usage reads are
 * suppressed and current usage withholds the Codex entry until the change
 * finishes and a post-cutover read of the new account settles.
 */
let draining = 0;
let cuttingOver = 0;
let cutoverGeneration = 0;

/** Marks one Codex sign-in change as draining; call the result once when it ends. */
export function beginCodexAccountTransition(): () => void {
  draining += 1;
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    draining -= 1;
  };
}

export interface CodexAccountCutoverLease {
  readonly generation: number;
  end(): void;
}

/**
 * Marks a terminal sign-in's cutover of the shared app-server as pending; it
 * also drains. Call `end()` once when the suspend has settled.
 */
export function beginCodexAccountCutover(): CodexAccountCutoverLease {
  const generation = ++cutoverGeneration;
  const endTransition = beginCodexAccountTransition();
  cuttingOver += 1;
  let ended = false;
  return {
    generation,
    end(): void {
      if (ended) return;
      ended = true;
      cuttingOver -= 1;
      endTransition();
    },
  };
}

/** Allocates a newer monotonic cutover generation for a managed login cutover. */
export function nextCodexAccountCutoverGeneration(): number {
  return ++cutoverGeneration;
}

/** Whether a Codex sign-in change may still serve the previous account. */
export function isCodexAccountTransitionDraining(): boolean {
  return draining > 0;
}

/** Whether a terminal sign-in has not yet suspended the shared app-server. */
export function isCodexAccountCutoverPending(): boolean {
  return cuttingOver > 0;
}
