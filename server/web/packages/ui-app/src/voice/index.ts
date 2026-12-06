// Desktop voice features (CAN-8467, CAN-8468): read aloud in the reply
// action row, voice mode in the chat composers and the Voice settings
// sections, over `client.voiceFeatures`.
export { TurnReadAloudAction } from './TurnReadAloudAction';
export { VoiceSettingsSections } from './VoiceSettingsSections';
export {
  ComposerVoiceModeButton,
  ComposerVoiceModeRow,
  useComposerVoiceMode,
  voiceModeComposerKey,
  type ComposerVoiceMode,
} from './VoiceModeControls';
export {
  useReadAloudActiveKey,
  useReadAloudTurnState,
  useVoiceFeatures,
} from './use-voice-features';
