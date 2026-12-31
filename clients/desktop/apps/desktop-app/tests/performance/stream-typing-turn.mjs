export const STREAM_TYPING_MARKER = 'Canopy-CPERF-STREAM-TYPING';
export const STREAM_TYPING_TOOL_NAME = 'mcp__canopy__GetScriptOutput';

export function streamTypingStepText(index) {
  return `Step ${index + 1} of the streamed reply: ${'output keeps arriving while the composer is typed into. '.repeat(3)}`;
}

export const STREAM_TYPING_COMPLETION_TEXT = `${STREAM_TYPING_MARKER} complete.`;

export const STREAM_TYPING_PROMPT = `[${STREAM_TYPING_MARKER}] Stream a long reply.`;

export function streamTypingTurn(config) {
  return {
    steps: config.streamTypingSteps,
    stepMs: Math.round(config.streamTypingReplyMs / config.streamTypingSteps),
  };
}

export function streamTypingToolCall(index) {
  return {
    id: `toolu_perf_stream_typing_${index}`,
    name: STREAM_TYPING_TOOL_NAME,
    input: { scriptId: `stream-typing-${index}` },
  };
}
