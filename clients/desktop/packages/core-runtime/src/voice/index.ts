// `core.voice.*` (CAN-8467): the synthesis model desktop voice features
// speak with, which voices it installs, and when to download or remove it.
// It shares the speech model store `core.dictation.*` manages.
export {
  createCoreVoiceHandlers,
  type CoreVoiceHandlerOptions,
  type CoreVoiceHandlers,
} from './handlers';
export {
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_MODEL,
  KOKORO_EN_US_VOICES,
  VOICE_CHOICES,
  isVoiceModelId,
  resolveVoiceId,
  type VoiceModelManifestEntry,
} from './manifest';
// Voice mode's conversation (CAN-8468): the voice agent, its handoffs and
// the speech rules phone calls share.
export {
  DEFAULT_VOICE_CONVERSATION_LIMITS,
  VoiceAgentUnavailableError,
  VoiceChatUnavailableError,
  createCoreVoiceConversationHandlers,
  handoffMessage,
  voiceAgentSystemPrompt,
  voiceContextPrompt,
  type CoreVoiceConversationHandlers,
  type CoreVoiceConversationHost,
  type VoiceChatContext,
  type VoiceContextMessage,
  type VoiceConversationLimits,
  type VoiceHandoffTurnState,
  type VoiceModelRequest,
  type VoiceTurnRecord,
} from './conversation';
export {
  HANDOFF_MARKER,
  PhraseChunker,
  SUMMARY_SYSTEM_PROMPT,
  classifyConfirmation,
  handoffTitle,
  mayBeHandoff,
  parseHandoff,
  speakable,
  voiceSystemPrompt,
  withoutClosingPunctuation,
  type VoiceSystemPromptOptions,
} from './speech';
