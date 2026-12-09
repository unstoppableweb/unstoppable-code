/**
 * The reply to `activity:read-chat-workflow-run` (CAN-8572): a chat's
 * workflow run from another computer, untrusted. Unknown keys are stripped
 * on purpose, at every level, so a newer host's extra fields don't hide its
 * run. Every list has a bound and every string is cut to one, so a long field
 * can't drop the rest of the run; a reply outside the schema reads as no run.
 * Paired desktops and web Remote Control read it through this one schema.
 */
import { z } from 'zod';

const TEXT_LIMIT = 512;
const PROSE_LIMIT = 4_000;
const LIST_LIMIT = 200;

const runText = z.string().transform((value) => value.slice(0, TEXT_LIMIT));
const runProse = z.string().transform((value) => value.slice(0, PROSE_LIMIT));
const runCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
// Times and durations come from file times, so they can be fractional.
const runTime = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const workflowRunAgent = z.object({
  index: runCount,
  label: runText,
  phaseIndex: runCount,
  phaseTitle: runText,
  agentId: runText,
  agentType: runText,
  model: runText.optional(),
  state: runText,
  lastToolName: runText.optional(),
  lastToolSummary: runText.optional(),
  promptPreview: runProse.optional(),
  resultPreview: runProse.optional(),
  tokens: runCount.optional(),
  toolCalls: runCount.optional(),
  durationMs: runTime.optional(),
  startedAt: runTime.optional(),
  settledAt: runTime.optional(),
  error: runProse.optional(),
});
const workflowRunReplySchema = z.object({
  runId: runText,
  taskId: runText.optional(),
  status: runText,
  workflowName: runText.optional(),
  summary: runProse.optional(),
  durationMs: runTime.optional(),
  agentCount: runCount.optional(),
  totalTokens: runCount.optional(),
  totalToolCalls: runCount.optional(),
  phases: z
    .array(z.object({ title: runText, detail: runProse.optional() }))
    .max(LIST_LIMIT),
  agents: z.array(workflowRunAgent).max(LIST_LIMIT),
  result: runProse.optional(),
  startedAt: runTime.optional(),
  lastActivityAt: runTime.optional(),
});

/** A chat's workflow run as another computer reports it, validated. */
export type WorkflowRunReply = z.output<typeof workflowRunReplySchema>;

/** A chat's workflow run from another computer, or null outside its schema. */
export function parseWorkflowRunReply(value: unknown): WorkflowRunReply | null {
  const parsed = workflowRunReplySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The most a paired window takes of a workflow agent's transcript, in
 * characters, and of a background task's output, in UTF-8 bytes. The host
 * sends no more once it has redacted them (CAN-9791).
 */
export const PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT = 8 * 1024 * 1024;
export const PAIRED_TASK_OUTPUT_BYTE_LIMIT = 1024 * 1024;
