import 'package:computer_connect_core/computer_connect_core.dart'
    show BotIdentityView;
import 'package:mobile/ui/core/orchestrator_name.dart';

import 'voice_mode_state.dart';

/// The Orchestrator's project, whose chats show its default glyph and name
/// when the computer predates sending the chat's Bot.
const voiceOrchestratorProjectId = 'app-advisor';

/// Who has the floor in a call, which colors voice mode's focal and names
/// the speaker under it.
enum VoiceModeTalker {
  /// The voice agent speaks.
  agent,

  /// The person's turn: the microphone listens.
  person,

  /// Nobody: connecting, thinking, or muted.
  none,
}

VoiceModeTalker voiceModeTalker(VoiceModeState state) => switch (state.phase) {
  VoiceModePhase.speaking => VoiceModeTalker.agent,
  VoiceModePhase.listening => VoiceModeTalker.person,
  _ => VoiceModeTalker.none,
};

/// What the call's agent is called: the chat's Bot, the Orchestrator for its
/// chats, otherwise the voice agent.
String voiceAgentName(BotIdentityView? bot, String? projectId) {
  final name = bot?.name.trim() ?? '';
  if (name.isNotEmpty) return name;
  if (projectId == voiceOrchestratorProjectId) {
    return orchestratorDisplayName(null);
  }
  return 'Voice agent';
}

/// The words voice mode shows: the [live] line of whoever talks now, and
/// the other side's words still on screen as [previous]. Only what the
/// state holds; either is null when empty.
typedef VoiceModeCaptions = ({
  String? previous,
  String? live,
  bool liveIsAgent,
});

VoiceModeCaptions voiceModeCaptions(VoiceModeState state) {
  final heard = state.liveText.trim();
  final said = state.agentText.trim();
  String? orNull(String text) => text.isEmpty ? null : text;
  // The person's words lead while they talk; the agent's once it speaks.
  if (heard.isNotEmpty && state.phase != VoiceModePhase.speaking) {
    return (previous: orNull(said), live: heard, liveIsAgent: false);
  }
  if (said.isNotEmpty) {
    return (previous: orNull(heard), live: said, liveIsAgent: true);
  }
  return (previous: null, live: orNull(heard), liveIsAgent: false);
}
