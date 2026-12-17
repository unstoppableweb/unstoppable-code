import 'voice_mode_state.dart';

/// The one sentence voice mode shows about whose turn it is, in the same
/// order and words as the shared `voiceModeTurnLine` on desktop and web
/// (`voice-mode-turn-line.ts`). [computerName] is the computer's name while
/// reconnecting, when known; [agentName] who the phone calls, while it
/// does. Empty while voice mode is off.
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
    // Only a download says more than that the call is being placed.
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

/// Where the call stands, for the lock screen and the ongoing notification.
/// Never names the chat or the computer: the lock screen shows it to anyone
/// holding the phone. A status line rather than a prompt, so it has no
/// ellipsis and doesn't tell the person what to do.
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
