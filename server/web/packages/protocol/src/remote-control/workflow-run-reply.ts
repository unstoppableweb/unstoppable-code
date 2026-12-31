import { z } from 'zod';

const TEXT_LIMIT = 512;
const PROSE_LIMIT = 4_000;
const LIST_LIMIT = 200;

const runText = z.string().transform((value) => value.slice(0, TEXT_LIMIT));
const runProse = z.string().transform((value) => value.slice(0, PROSE_LIMIT));
const runCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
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

export type WorkflowRunReply = z.output<typeof workflowRunReplySchema>;

export function parseWorkflowRunReply(value: unknown): WorkflowRunReply | null {
  const parsed = workflowRunReplySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const PAIRED_AGENT_TRANSCRIPT_CHAR_LIMIT = 8 * 1024 * 1024;
export const PAIRED_TASK_OUTPUT_BYTE_LIMIT = 1024 * 1024;
