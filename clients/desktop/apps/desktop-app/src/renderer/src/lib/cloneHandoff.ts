export const CLONE_HANDOFF_DELAY_MS = 3_000;

export function waitForCloneHandoff(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, CLONE_HANDOFF_DELAY_MS);
  });
}
