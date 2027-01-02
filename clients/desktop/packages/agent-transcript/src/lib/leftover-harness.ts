import type { ModelHarness } from '../chat-state/model-harnesses';

interface SavedAgent {
  providerType?: string;
  model?: string;
  executionHarness?: ModelHarness;
  executionHarnessExplicitlyChosen?: boolean;
}

export function leftoverHarnessOf(tab: SavedAgent): ModelHarness | undefined {
  const { executionHarness } = tab;
  return tab.providerType === 'codex' &&
    !tab.model &&
    tab.executionHarnessExplicitlyChosen !== true &&
    (executionHarness === 'claude' ||
      executionHarness === 'cursor' ||
      executionHarness === 'copilot' ||
      executionHarness === 'antigravity')
    ? executionHarness
    : undefined;
}

export function runningHarnessOf(tab: SavedAgent): ModelHarness | undefined {
  return leftoverHarnessOf(tab) ? 'codex' : tab.executionHarness;
}

export function movesToCodex(before: SavedAgent, after: SavedAgent): boolean {
  return (
    !before.model &&
    before.providerType !== undefined &&
    before.providerType !== 'codex' &&
    before.executionHarness !== 'codex' &&
    after.providerType === 'codex'
  );
}

export function clearHarness(tab: SavedAgent): void {
  delete tab.executionHarness;
  delete tab.executionHarnessExplicitlyChosen;
}
