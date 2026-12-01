/**
 * Suggested prompts for the `/chat` entry screen, mirroring the desktop Home
 * surface's mechanism (`apps/desktop-app/src/renderer/src/components/
 * suggestions/`) without reusing its pool.
 *
 * The desktop pool is five code prompts — "Explain the architecture of this
 * codebase", "Find and fix a small bug worth cleaning up" — written for
 * someone with a repo open, and its picker interleaves prompts across the
 * user's enabled MCP servers. Neither applies here. `/chat` in a browser is
 * reachable by a guest with no account, no code, and no connectors, so this
 * module takes the generic path only: one flat pool, one shuffle.
 *
 * The copy bar is the one `newTaskHeadings.ts` already sets for this surface,
 * with one grammatical difference. Headings must be open questions, because a
 * heading is asking. These are tappable rows, so they are imperatives — the
 * desktop pool's grammar is right, only its subject matter changes. The rest
 * carries over: no build/ship/debug vocabulary, sentence case, plain rather
 * than clever, and nothing that presumes a previous visit.
 *
 * Nothing here names the product. Any user-visible product name has to come
 * from the brand runtime rather than a literal, and a prompt about a task the
 * visitor wants done does not need one.
 */

export interface SuggestedPrompt {
  /**
   * Stable id used for telemetry context and UI-automation testids. It is the
   * ONLY part of a prompt that may leave the client: prompt text is inert here
   * but the composer draft it seeds is not, and keeping the two on the same
   * rule means no later edit can quietly start shipping typed text.
   */
  readonly id: string;
  readonly text: string;
}

/** How many rows the entry screen shows. Three, matching desktop. */
export const MAX_SUGGESTED_PROMPTS = 3;

/**
 * The pool, in the cowork register: a visitor with something they want done,
 * not a developer with a repo.
 *
 * Order here is not display order — {@link pickSuggestedPrompts} shuffles —
 * but ids are positional, so entries may be appended or edited in place and
 * must not be reordered or spliced out of the middle once telemetry has
 * started reading them.
 */
export const COWORK_SUGGESTED_PROMPTS: readonly SuggestedPrompt[] = [
  'Summarize a long document I paste in',
  'Turn my rough notes into a clear plan',
  'Draft an email I have been putting off',
  "Explain something I don't understand yet",
  'Compare two options and weigh the tradeoffs',
  'Break a big job into small steps',
  'Rewrite this so it sounds more like me',
  'Give me feedback on something I wrote',
  'Make a checklist I can actually follow',
  'Turn a messy list into a table',
  'Plan a trip around a few fixed dates',
  'Help me think through a decision',
  'Find the questions I should be asking',
  'Practice a conversation I am nervous about',
  'Suggest a name for something I am starting',
].map((text, index) => ({ id: `cowork-${index + 1}`, text }));

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Picks up to {@link MAX_SUGGESTED_PROMPTS} distinct prompts. Deterministic
 * for a given `random`, which is what makes it testable and what lets a caller
 * seed it.
 */
export function pickSuggestedPrompts(
  pool: readonly SuggestedPrompt[] = COWORK_SUGGESTED_PROMPTS,
  random: () => number = Math.random,
): readonly SuggestedPrompt[] {
  return shuffled(pool, random).slice(0, MAX_SUGGESTED_PROMPTS);
}

/**
 * Picks the set for one page load.
 *
 * WHERE THIS IS CALLED IS THE WHOLE CONTRACT, and the answer differs by host.
 *
 * On `/chat` it MUST be called on the server — from a server component, whose
 * result is then passed down as a prop — for exactly the reason
 * `pickNewTaskHeading` documents in `newTaskHeadings.ts`. `RemoteControlShell` is a statically imported
 * client component, so Next server-renders it: picking during render gives the
 * server and the browser different rows and React reports a hydration
 * mismatch. Picking in a mount effect instead trades the mismatch for a
 * visible swap of the rows after first paint. Choosing once on the server and
 * threading the value down has neither problem and re-rolls on every full page
 * load, which is the behavior wanted.
 *
 * On the /work marketing hero the opposite holds. `HomeGuestComposer` is mounted
 * through `next/dynamic({ ssr: false })`, so there is no server render to
 * mismatch against and a client pick is correct there. Do not copy either
 * host's answer into the other.
 */
export function pickCoworkSuggestedPrompts(): readonly SuggestedPrompt[] {
  return pickSuggestedPrompts();
}

/**
 * The cowork rows a pre-session composer handed over, from the comma-separated
 * ids in `SUGGESTED_PROMPTS_HANDOFF_PARAM`, or `null` to re-pick.
 *
 * The route re-picks on every full page load, so without this the guest's send
 * re-rolls the rows under the composer. On a phone that moves the composer,
 * because the column is pinned toward the bottom and some prompts wrap to two
 * lines there on purpose (`suggested-prompt-rows.tsx`). A handoff is never
 * trusted: anything but up to {@link MAX_SUGGESTED_PROMPTS} distinct pool ids
 * is treated as absent.
 */
export function coworkSuggestedPromptsFromHandoff(
  value: string | string[] | undefined,
): readonly SuggestedPrompt[] | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ids = value.split(',');
  if (ids.length > MAX_SUGGESTED_PROMPTS || new Set(ids).size !== ids.length) {
    return null;
  }
  const prompts: SuggestedPrompt[] = [];
  for (const id of ids) {
    const prompt = COWORK_SUGGESTED_PROMPTS.find((entry) => entry.id === id);
    if (prompt === undefined) return null;
    prompts.push(prompt);
  }
  return prompts;
}
