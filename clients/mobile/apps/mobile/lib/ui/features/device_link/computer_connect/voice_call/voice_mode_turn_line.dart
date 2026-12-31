import 'voice_mode_state.dart';

String voiceModeTurnLine(
  VoiceModeState state, {
  String? computerName,
  String? agentName,
}) {
  final name = computerName?.trim() ?? '';
  final agent = agentName?.trim() ?? '';
  final calling = agent.isEmpty ? 'Calling…' : 'Calling $agent…';
  return switch (state) {
    VoiceModeState(phase: VoiceModePhase.idle) => '',
    VoiceModeState(phase: VoiceModePhase.preparing, speechModels: _?) =>
      switch (state.downloadPercent) {
        final percent? => 'Getting voice ready, $percent%',
        null => 'Getting voice ready…',
      },
    VoiceModeState(outgoing: true) => calling,
    VoiceModeState(phase: VoiceModePhase.connecting) =>
      name.isEmpty ? 'Connecting…' : 'Connecting to $name…',
    VoiceModeState(phase: VoiceModePhase.muted) => 'Muted',
    VoiceModeState(proposal: _?) => 'Say yes or no, or tap',
    VoiceModeState(phase: VoiceModePhase.speaking) => 'Talk to interrupt',
    VoiceModeState(phase: VoiceModePhase.thinking) => 'Thinking…',
    VoiceModeState(handoffWorking: true) => 'The agent is working on it',
    _ => 'Go ahead',
  };
}

String voiceModeStateLabel(VoiceModeState state) => switch (state) {
  VoiceModeState(outgoing: true) => 'Calling',
  VoiceModeState(phase: VoiceModePhase.muted) => 'Muted',
  VoiceModeState(live: false) => 'Connecting',
  VoiceModeState(proposal: _?) => 'Waiting for your answer',
  VoiceModeState(phase: VoiceModePhase.speaking) => 'Speaking',
  VoiceModeState(phase: VoiceModePhase.thinking) => 'Thinking',
  VoiceModeState(handoffWorking: true) => 'The agent is working on it',
  _ => 'Listening',
};
