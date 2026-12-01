/**
 * The streamed turn `chat-stream-typing` and `paired-chat-stream-typing`
 * share (CAN-7934). The local chat gets it from the mock model, one model
 * step per paragraph; the scripted paired computer plays the same steps
 * through its pushes. Kept free of imports: the scripted computer's bundle
 * includes it.
 */

export const STREAM_TYPING_MARKER = 'Canopy-CPERF-STREAM-TYPING';
export const STREAM_TYPING_TOOL_NAME = 'mcp__canopy__GetScriptOutput';

/** The text of step `index` (0-based). */
export function streamTypingStepText(index) {
  return `Step ${index + 1} of the streamed reply: ${'output keeps arriving while the composer is typed into. '.repeat(3)}`;
}

export const STREAM_TYPING_COMPLETION_TEXT = `${STREAM_TYPING_MARKER} complete.`;

/** The message that starts the turn. */
export const STREAM_TYPING_PROMPT = `[${STREAM_TYPING_MARKER}] Stream a long reply.`;

/**
 * The turn's plan from a run's configuration: `steps` steps sharing
 * `streamTypingReplyMs`, each a paragraph and one tool call.
 */
export function streamTypingTurn(config) {
  return {
    steps: config.streamTypingSteps,
    stepMs: Math.round(config.streamTypingReplyMs / config.streamTypingSteps),
  };
}

/** The tool call of step `index`. */
export function streamTypingToolCall(index) {
  return {
    id: `toolu_perf_stream_typing_${index}`,
    name: STREAM_TYPING_TOOL_NAME,
    input: { scriptId: `stream-typing-${index}` },
  };
}
