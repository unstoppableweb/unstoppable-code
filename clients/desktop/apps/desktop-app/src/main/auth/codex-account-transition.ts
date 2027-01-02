let draining = 0;
let cuttingOver = 0;
let cutoverGeneration = 0;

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

export function nextCodexAccountCutoverGeneration(): number {
  return ++cutoverGeneration;
}

export function isCodexAccountTransitionDraining(): boolean {
  return draining > 0;
}

export function isCodexAccountCutoverPending(): boolean {
  return cuttingOver > 0;
}
