/**
 * Native Codex sign-in changes whose old sessions are still being retired
 * (CAN-9909). While one drains, the shared app-server may still answer for
 * the previous account, so a usage read can describe it; the provider usage
 * projection withholds the Codex entry until the retirement finishes and a
 * read of the new account settles.
 */
let draining = 0;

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

/** Whether a Codex sign-in change is still retiring the previous account's sessions. */
export function isCodexAccountTransitionDraining(): boolean {
  return draining > 0;
}
