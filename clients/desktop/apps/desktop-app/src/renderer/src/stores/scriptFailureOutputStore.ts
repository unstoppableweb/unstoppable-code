import { create } from 'zustand';
import type { ScriptOutputModalProps } from '@canopy/ui-app';

export type FailedScriptRun = ScriptOutputModalProps['run'];

export const useScriptFailureOutputStore = create<{
  run: FailedScriptRun | null;
}>(() => ({ run: null }));

export function openScriptFailureOutput(run: FailedScriptRun): void {
  useScriptFailureOutputStore.setState({ run });
}

export function closeScriptFailureOutput(): void {
  useScriptFailureOutputStore.setState({ run: null });
}
