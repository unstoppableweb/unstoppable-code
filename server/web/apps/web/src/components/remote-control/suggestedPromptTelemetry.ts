// STATUS: UNWIRED. No production code calls `setSuggestedPromptReporter`, so
// `trackSuggestedPromptSelection` drops every event and NO suggested-prompt
// data is being collected today. This is intentional and is explained under
// "TRANSPORT IS NOT WIRED YET" below — do not read the presence of this module
// as evidence that the event is live.

import type { SuggestedPrompt } from './suggestedPrompts';

/**
 * Selection telemetry for the suggested-prompt rows, mirroring desktop's
 * `suggestedPromptTelemetry.ts` contract on the web.
 *
 * It ships with the feature rather than after it for one reason: without it
 * there is no way to learn which pool entries earn their place as the pool
 * grows, and retrofitting an event onto rows that have already shipped means
 * a gap in exactly the window the data is most interesting.
 *
 * THE PRIVACY RULE IS THE POINT. The event carries the stable prompt id, its
 * position in the rendered set, and which surface rendered it. It carries no
 * prompt text and, emphatically, nothing the visitor typed. Desktop's own
 * contract is that "prompt text itself never leaves the client"; this surface
 * is anonymous by definition, which makes the rule stricter here, not looser.
 *
 * TRANSPORT IS NOT WIRED YET, DELIBERATELY. `apps/web` has no client-side
 * analytics identity today — no PostHog, no gtag, no event bus — and the
 * decision was to ride whatever identity already exists rather than mint one
 * for a guest surface. There is nothing to ride. So this module defines the
 * event and the seam, defaults to dropping the event, and leaves the sink for
 * whoever picks the transport. Everything above the seam is finished: callers
 * emit through {@link trackSuggestedPromptSelection} and never construct an
 * event themselves, so wiring a transport later is one call to
 * {@link setSuggestedPromptReporter} and touches no call site.
 */

/** Which host rendered the rows. */
export type SuggestedPromptSurface = 'chat' | 'home';

/** The stable event name, for whatever transport eventually carries it. */
export const SUGGESTED_PROMPT_SELECTION_EVENT = 'suggested_prompt_selection';

/**
 * The complete payload. Ids and positions only.
 *
 * Adding a field here is the moment to re-read the privacy rule above: any
 * value derived from what the visitor typed, or from the prompt text itself,
 * does not belong on this event.
 */
export interface SuggestedPromptSelectionEvent {
  readonly surface: SuggestedPromptSurface;
  /** `SuggestedPrompt.id`, never `SuggestedPrompt.text`. */
  readonly id: string;
  /** Zero-based position in the rendered set. */
  readonly index: number;
}

export type SuggestedPromptReporter = (
  event: SuggestedPromptSelectionEvent,
) => void;

let reporter: SuggestedPromptReporter | null = null;

/**
 * Installs the transport. Pass `null` to uninstall, which is what a test
 * teardown wants.
 */
export function setSuggestedPromptReporter(
  next: SuggestedPromptReporter | null,
): void {
  reporter = next;
}

/**
 * Records a tap on one suggested-prompt row.
 *
 * Never throws: a telemetry sink is not allowed to break the interaction it is
 * observing, and the interaction here is the visitor's first action on the
 * surface. A reporter that throws is swallowed.
 */
export function trackSuggestedPromptSelection(
  surface: SuggestedPromptSurface,
  prompt: SuggestedPrompt,
  index: number,
): void {
  const sink = reporter;
  if (sink === null) {
    return;
  }
  try {
    sink({ surface, id: prompt.id, index });
  } catch {
    // Intentionally ignored. See the docstring.
  }
}
