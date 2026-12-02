import { BRAND } from '@canopy/brand/current';
import { voiceSystemPrompt as sharedVoiceSystemPrompt } from '@canopy/core-runtime/voice';

/**
 * Phone calls' conversation prompt (CAN-8312). The speech rules and parsers
 * live in `@canopy/core-runtime/voice`, which voice mode shares (CAN-8468);
 * a phone call hands its work to the Orchestrator.
 */
export {
  HANDOFF_MARKER,
  PhraseChunker,
  SUMMARY_SYSTEM_PROMPT,
  classifyConfirmation,
  handoffTitle,
  mayBeHandoff,
  parseHandoff,
  speakable,
  withoutClosingPunctuation,
} from '@canopy/core-runtime/voice';

export function voiceSystemPrompt(): string {
  return sharedVoiceSystemPrompt({
    productName: BRAND.displayName,
    agentLabel: 'the Orchestrator',
  });
}
