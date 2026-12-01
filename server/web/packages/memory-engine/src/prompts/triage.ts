import { conversationExcerpt } from '../chunk';
import { MEMORY_CONSTANTS } from '../constants';
import type { Episode } from '../types';

export interface TriageResponse {
  worthDistilling: boolean;
  reason: string;
}

export const TRIAGE_SYSTEM_PROMPT = `You screen engineering AI-session conversation excerpts to decide whether a
session is worth mining for durable team knowledge. Durable knowledge means:
configuration facts, environment gotchas, root causes of bugs, "X means Y"
mappings, decisions with stated reasons, non-obvious tool/infra behavior —
things a DIFFERENT engineer in a DIFFERENT session would benefit from knowing.

NOT durable: routine feature work, code edits without discoveries, test runs,
refactors, benchmark/demo runs, verifying that code just written works,
anything whose value ends when the session ends.

The excerpts show only user/assistant text, not tool output, so judge
plausibility: answer true when the conversation suggests durable knowledge was
discovered or discussed, even if the proof would live in tool output.

Be strict. Most sessions contain nothing durable. When unsure, answer false.
Respond with JSON matching the schema.`;

// Per-turn `summaryText` was designed as triage's screening input, but no
// producer populates it yet (the desktop never sends
// `TelemetryTurnPayload.summary`), so the screen reads bounded user/assistant
// excerpts of the real conversation instead.
export function buildTriageUserPrompt(episode: Episode): string {
  const excerptLines = episode.turns
    .slice(-200)
    .map((turn) => {
      const excerpt = conversationExcerpt(
        turn,
        MEMORY_CONSTANTS.TRIAGE_TURN_EXCERPT_CHARS,
      );
      return `- ${turn.referenceTime.toISOString().slice(0, 10)} ${excerpt || '(no content)'}`;
    })
    .join('\n');
  return `Workspace: ${episode.worktreeName ?? 'unknown'} (repo: ${episode.repoName ?? 'unknown'})
Session conversation excerpts (user/assistant text only), oldest first:
${excerptLines}

Does this session plausibly contain durable team knowledge?`;
}
