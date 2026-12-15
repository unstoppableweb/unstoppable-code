// Voice features (CAN-8467, CAN-8468): read aloud in the reply action row
// and the Voice settings sections over `client.voiceFeatures`, and voice
// mode in the chat composers over `client.voiceMode` (CAN-8620).
export { TurnReadAloudAction } from './TurnReadAloudAction';
export {
  agentSentReadKey,
  agentSentReadKeyMessageId,
} from './agent-sent-read-key';
export { VoiceSettingsSections } from './VoiceSettingsSections';
export {
  readAloudNoticeToast,
  useReadAloudNotices,
  type ReadAloudNoticeToast,
} from './read-aloud-notices';
export {
  ComposerVoiceModeButton,
  ComposerVoiceModeFailure,
  ComposerVoiceModeSurface,
  VOICE_MODE_BAR_FROM_PX,
  VOICE_MODE_VIEW_BELOW_PX,
  VoiceModeViewHost,
  nextVoiceModePresentation,
  useComposerVoiceMode,
  useVoiceModeIdentity,
  useVoiceModePresentation,
  voiceModeComposerKey,
  type ComposerVoiceMode,
  type VoiceModePresentation,
  type VoiceModeViewHostValue,
} from './VoiceModeControls';
export {
  useReadAloudActiveKey,
  useReadAloudTurnState,
  useVoiceFeatures,
} from './use-voice-features';
