import { isE2eBuild } from '../lib/e2e-gate';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface SkillSuggestionGateChange {
  enabled: boolean;
  cause: 'preference' | 'source';
}
type GateListener = (change: SkillSuggestionGateChange) => void;

let preferenceEnabled = false;
let preferenceKnown = false;
let sourceAllowed = true;
const listeners = new Set<GateListener>();

export function isSkillSuggestionsPreferenceEnabled(): boolean {
  return preferenceEnabled;
}

export function isSkillSuggestionsEnabled(): boolean {
  return sourceAllowed && preferenceEnabled;
}

export function isSkillSuggestionScanEnabled(): boolean {
  return isSkillSuggestionsEnabled() && !isE2eBuild();
}

function emit(change: SkillSuggestionGateChange): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(change);
    } catch (error) {
      logMainProcessWarn('[skill-suggestions] gate listener failed', error);
    }
  }
}

export function setSkillSuggestionsPreference(enabled: boolean): void {
  if (preferenceKnown && enabled === preferenceEnabled) return;
  preferenceKnown = true;
  const before = isSkillSuggestionsEnabled();
  preferenceEnabled = enabled;
  const after = isSkillSuggestionsEnabled();
  if (!enabled || before !== after) {
    emit({ enabled: after, cause: 'preference' });
  }
}

export function setSkillSuggestionsSourceAllowed(allowed: boolean): void {
  const before = isSkillSuggestionsEnabled();
  sourceAllowed = allowed;
  const after = isSkillSuggestionsEnabled();
  if (before !== after) emit({ enabled: after, cause: 'source' });
}

export function onSkillSuggestionsGateChanged(
  listener: GateListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
