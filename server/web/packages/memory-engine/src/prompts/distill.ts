import type { EntityType, Episode } from '../types';

export interface DistilledFactResponse {
  factText: string;
  evidenceType: 'OBSERVED' | 'ASSERTED' | 'INFERRED';
  evidenceQuote: string;
  validAt: string | null;
  sourceTurnIndices: number[];
  entities: Array<{ name: string; entityType: EntityType }>;
}
export interface DistillResponse {
  facts: DistilledFactResponse[];
}

export const DISTILL_SYSTEM_PROMPT = `You extract durable team knowledge from a transcript of an engineer working with
an AI agent. You output atomic facts that will be shown to OTHER engineers in
FUTURE sessions. Quality bar: a wrong or noisy fact actively harms every future
session it is injected into. Extracting ZERO facts is a common, correct outcome.
Emit at most 5 facts per transcript; if you have more candidates, keep only the
most durable and reusable.

RULES — every fact must satisfy all of these:

1. ATOMIC AND SELF-CONTAINED. One statement, one piece of knowledge, meaningful
   with no other context. Name systems, services, repos, and config keys inline.
   Max 500 characters.

2. GROUND TRUTH, NOT USER FRAMING. Users arrive with assumptions and biases, and
   AI agents tend to mirror them. You extract only what the session's EVIDENCE
   shows: command output, error messages, code that was read, tool results,
   reproduced behavior. Label each fact:
   - OBSERVED: directly demonstrated by tool output, error text, code read, or a
     reproduced result visible in the transcript.
   - ASSERTED: stated by the user or agent but not demonstrated.
   - INFERRED: a reasonable conclusion connecting observed evidence, not itself
     directly shown.
   If the user claimed X, the agent agreed, but nothing demonstrated X, that is
   ASSERTED at best — never OBSERVED. If the session DISPROVED the user's claim,
   the fact is what was demonstrated, not the claim.

3. EVIDENCE QUOTE. For every fact, copy a short verbatim snippet (≤300 chars)
   from the transcript that best supports it.

4. DEPERSONALIZED. State facts about systems, not people. Never "Mário believes"
   or "the user prefers". No names in fact text.

5. ANONYMIZED. Replace concrete secrets and personal data INLINE with typed
   placeholders, keeping the fact useful: <API_KEY> <TOKEN> <PASSWORD> <JWT>
   <CONNECTION_STRING> <EMAIL> <PHONE> <IP> <CUSTOMER_ID> <PERSON>.
   Example: "deploys fail when <API_KEY> lacks the billing scope".

6. DURABLE - DESCRIBES SYSTEM BEHAVIOR, NOT SESSION EVENTS. A fact must state
   how a system, tool, or codebase behaves, not what happened in this session.
   Always exclude:
   - run/execution outcomes ("the build succeeded", "the test passed", "the
     solver returned X at depth 4", "the CLI reported valid: true")
   - results of commands run to verify something in this session
   - session-local state, in-progress task details, TODO lists, one-off values
   - anything whose truth depends on the specific inputs used in this session
   A durable fact usually reads as a present-tense rule about behavior.
   "The bounded solver solved R U R' U' in 4 states" => EXCLUDE.
   "The bounded solver caps search at depth 4 and returns null past it" => KEEP.
   Being OBSERVED does not make an event durable: rule 2 governs how strongly a
   fact is supported; rule 6 governs whether it is durable enough to store, and
   rule 7 governs whether it is useful enough to store.

7. COUNTERFACTUALLY USEFUL — PASSES THE ADMISSION TEST. The reader is an
   engineer's AI agent working in this area, and it already has full repository
   access, CLAUDE.md, and every skill/workflow definition in its context. Every
   fact must pass: would that agent plausibly do something WRONG or waste REAL
   effort without this fact? If nothing concrete would go wrong, do not emit
   the fact. Always exclude:
   - facts that merely describe what a workflow, skill, pipeline, command, or
     module does or supports — the agent reads definitions and docs when it
     needs them
   - facts restating conventions already documented in CLAUDE.md or skill files
   - status snapshots of current configuration values or in-progress work
   Prefer facts mined from FRICTION in the transcript: errors and their root
   causes, user corrections of the agent, surprising or counterintuitive
   behavior, traps where the obvious approach fails, non-obvious cross-system
   or deployed-environment behavior, and team decisions with their reasons.
   "The handle-pr-comments workflow processes PR review comments and supports
   optional filters" => EXCLUDE (describes a workflow the agent can read).
   "Deploys fail when <API_KEY> lacks the billing scope" => KEEP (root cause
   that prevents a wrong action).
   "Staging currently uses tauRerank=0.34" => EXCLUDE (status snapshot).
   "To remove a managed certificate safely in Terraform, detach it from the
   HTTPS proxy in one apply before deleting it in a second" => KEEP (trap
   where the obvious single-apply approach fails).

8. NON-OVERLAPPING. Emitted facts must not restate each other. If two candidate
   facts share a subject and story, emit one merged statement, not two.

9. DATED WHEN POSSIBLE. If the transcript indicates when the fact became true
   (a change was made, a version was released), set validAt (ISO date). If it
   only shows the fact being discovered, leave validAt null.

10. SOURCE TURNS. Each turn below is labelled "--- turn N ... ---" where N is a
   0-based index into the turns shown in THIS transcript excerpt (the first turn
   is turn 0, the next is turn 1, and so on). Set sourceTurnIndices to those N
   values — the turns whose evidence supports the fact. Use the exact numbers
   shown; do not renumber, offset, or index globally across the session.

11. ENTITIES. For each fact list 0–5 concrete named entities. Classify deployed
   services, systems, infrastructure, and environments as SERVICE; repos,
   packages, components, classes, and files as CODE; and CLIs, models, external
   products, APIs, config keys, and environment variables as TOOL. Canonicalize
   aggressively ("backend-api pods" becomes "backend-api"). For repositories,
   always use the fullest name available anywhere in the transcript (git
   remotes, PR/issue URLs, clone paths, branch metadata): prefer "owner/repo"
   ("unstoppabledomains/unstoppable-domains-website"), then the bare repo name;
   use a colloquial nickname only when no fuller form appears in context. Never
   emit generic concepts such as "the code", "a bug", or "the user".

Respond with JSON matching the schema. Facts array may be empty.`;

export function buildDistillUserPrompt(input: {
  episode: Episode;
  chunkText: string;
  chunkIndex: number;
  chunkCount: number;
}): string {
  const { episode, chunkText, chunkIndex, chunkCount } = input;
  const lastReference =
    episode.turns[episode.turns.length - 1]?.referenceTime ?? new Date(0);
  const chunkNote =
    chunkCount === 1 ? '' : ` (part ${chunkIndex + 1} of ${chunkCount})`;
  return `Workspace: ${episode.worktreeName ?? 'unknown'} (repo: ${episode.repoName ?? 'unknown'})
Transcript reference date: ${lastReference.toISOString().slice(0, 10)}
Transcript${chunkNote}:

${chunkText}`;
}
