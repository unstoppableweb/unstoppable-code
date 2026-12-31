export const CHAT_SUMMARY_TURN_MARKER = '<user_message_to_summarize>';
export const CHAT_SUMMARY_INSTRUCTIONS_FINGERPRINT =
  'expert at providing concise topic summaries';
export const CHAT_SUMMARY_FIXTURE_REPLY = 'Codex fixture topic summary';

export function isChatSummaryThreadStartParams(params) {
  return (
    typeof params?.developerInstructions === 'string' &&
    params.developerInstructions.includes(CHAT_SUMMARY_INSTRUCTIONS_FINGERPRINT)
  );
}

export function isChatSummaryTurnInput(input) {
  return JSON.stringify(input ?? null).includes(CHAT_SUMMARY_TURN_MARKER);
}
