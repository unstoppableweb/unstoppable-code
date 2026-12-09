import { isE2eBuild } from '../lib/e2e-gate';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * The single gate every repeat-task skill suggestion entry point checks
 * (CAN-385). The person's preference is the `skillSuggestionsEnabled` opt-out
 * (`isSkillSuggestionsOptedIn`); only that opt-out purges. The "Show
 * suggestions" switch in Settings never writes it: the switch off and a
 * dismissed kind pause (`setSkillSuggestionsSourceAllowed`), which stops
 * recording, surfacing and scans and keeps the history.
 *
 * - {@link isSkillSuggestionsEnabled}: recording, surfacing and IPC.
 * - {@link isSkillSuggestionScanEnabled}: additionally off in E2E builds, for
 *   the scheduler, backfill and model confirmation only, so Electron flows
 *   can still seed a suggestion and see its banner.
 */
export interface SkillSuggestionGateChange {
  enabled: boolean;
  /** What flipped: a source pause keeps data, a preference-off purges it. */
  cause: 'preference' | 'source';
}
type GateListener = (change: SkillSuggestionGateChange) => void;

// No work may start until the profile has been authoritatively read.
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

/**
 * Records the preference, from startup and from every committed save. A
 * change is announced only when it changes the effective gate or turns the
 * preference off (which purges data even while the source is paused).
 */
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

/** Master/category eligibility pauses production without authorizing a purge. */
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

export function resetSkillSuggestionsGateForTests(): void {
  listeners.clear();
  preferenceEnabled = false;
  preferenceKnown = false;
  sourceAllowed = true;
}
